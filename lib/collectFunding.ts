import type { BuildActionCallsContext, SupplySubmissionReview } from '@spicenet-io/spiceflow-ui'
import {
  concatHex, encodeFunctionData, getAddress, isAddressEqual, parseAbi, parseEther,
  parseEventLogs, zeroAddress, type Address, type PublicClient, type TransactionReceipt,
} from 'viem'
import { base } from 'viem/chains'
import { estimateL1Fee } from 'viem/op-stack'
import { BUILDER_DATA_SUFFIX } from './builderCode'
import { classifyOnchainSaleWindow, classifyTokenSupply, resolveOnchainSale } from './saleConfig'
import { buildEthMintCall, readMintFeeWithBound, ZORA_1155_TOKEN_INFO_ABI } from './zoraMint'

export interface CollectOrder {
  payer: Address
  collection: Address
  tokenId: bigint
  quantity: bigint
  comment: string
}

// Only the connected payer is funded. Collect (including its mintTo and
// referral decisions) is still an independent wallet confirmation on Base.
export async function readCollectCost(client: PublicClient, order: CollectOrder) {
  const { collection, tokenId, quantity, payer, comment } = order
  if (client.chain?.id !== base.id || quantity <= 0n) throw new Error('Check the Base edition.')
  const [sale, supply, block, mintFee, balance] = await Promise.all([
    resolveOnchainSale(client, collection, tokenId),
    client.readContract({ address: collection, abi: ZORA_1155_TOKEN_INFO_ABI, functionName: 'getTokenInfo', args: [tokenId] }),
    client.getBlock(),
    readMintFeeWithBound(client, collection),
    client.getBalance({ address: payer }),
  ])
  if (!sale || sale.currency !== 'eth' || sale.pricePerToken <= 0n ||
      classifyOnchainSaleWindow(sale, block.timestamp) !== 'live') {
    throw new Error('No active paid ETH sale for this artwork.')
  }
  const { remaining } = classifyTokenSupply(supply)
  if (remaining !== undefined && quantity > remaining) throw new Error('Not enough editions available.')

  const mint = buildEthMintCall({ tokenId, quantity, mintTo: payer, comment, mintFee, pricePerToken: sale.pricePerToken })
  const data = concatHex([encodeFunctionData(mint), BUILDER_DATA_SUFFIX ?? '0x'])
  const tx = { account: payer, to: collection, data, value: mint.value }
  // Estimate the real mint (including wallet limits) before the payer has
  // enough ETH. The override applies only to eth_estimateGas, never to the
  // balance used to compute the shortfall.
  const [gas, fees, l1] = await Promise.all([
    client.estimateGas({ ...tx, stateOverride: [{ address: payer, balance: mint.value + parseEther('1') }] }),
    client.estimateFeesPerGas(),
    estimateL1Fee(client, { ...tx, chain: base }),
  ])
  const operator = await client.readContract({
    address: base.contracts.gasPriceOracle.address,
    abi: parseAbi(['function getOperatorFee(uint256 gasUsed) view returns (uint256)']),
    functionName: 'getOperatorFee',
    args: [gas],
  })
  // Reserve the current fee cap plus data and operator fees, rounded up to
  // a micro-ETH so a few wei of normal gas movement do not invalidate a quote.
  const unit = 10n ** 12n
  const reserve = ((gas * fees.maxFeePerGas + l1 + operator + unit - 1n) / unit) * unit
  const total = mint.value + reserve
  return { ...order, ...sale, mintFee, reserve, balance, total, shortfall: total > balance ? total - balance : 0n }
}

export type CollectCost = Awaited<ReturnType<typeof readCollectCost>>
export type CollectReview = CollectCost & { isCurrent: () => boolean }

export function delivery(cost: CollectCost, amount: bigint, ctx: BuildActionCallsContext) {
  if (amount <= 0n || amount !== cost.shortfall || ctx.chainId !== base.id ||
      ctx.destinationToken !== zeroAddress || !ctx.beneficiary || !isAddressEqual(ctx.beneficiary, cost.payer)) {
    throw new Error('Review the Base wallet and amount again.')
  }
  return [{ to: cost.payer, value: amount, data: '0x' as const }]
}

export function checkFunding(cost: CollectCost, current: CollectCost, review: SupplySubmissionReview) {
  const asset = review.selectedAsset?.asset
  const quote = review.feeQuote
  if (!asset?.owner || !isAddressEqual(asset.owner, cost.payer) || asset.location !== 'external' ||
      asset._source !== 'wallet' || asset.chainId === base.id || asset.balanceError || asset.balanceStatus ||
      !quote?.sourceSpendCap || quote.sourceSpendCap <= 0n || quote.sourceSpendCap > asset.balance ||
      quote.destinationAmount !== cost.shortfall || !cost.shortfall ||
      !isAddressEqual(current.payer, cost.payer) || !isAddressEqual(current.collection, cost.collection) ||
      current.tokenId !== cost.tokenId || current.quantity !== cost.quantity || current.comment !== cost.comment ||
      current.balance !== cost.balance || current.shortfall !== cost.shortfall || current.reserve !== cost.reserve ||
      current.pricePerToken !== cost.pricePerToken || current.mintFee !== cost.mintFee ||
      current.saleStart !== cost.saleStart || current.saleEnd !== cost.saleEnd) {
    throw new Error('The sale, balance or quote changed. Close and review funding again.')
  }
}

export function hasCollectMint(
  receipt: Pick<TransactionReceipt, 'logs' | 'status'>, collection: Address, tokenId: bigint,
  mintTo: Address, quantity: bigint,
) {
  if (receipt.status !== 'success') return false
  const transfers = parseEventLogs({
    abi: parseAbi(['event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)']),
    logs: receipt.logs,
  })
  return transfers.reduce((sum, { address, args }) =>
    getAddress(address) === getAddress(collection) && args.from === zeroAddress &&
    isAddressEqual(args.to, mintTo) && args.id === tokenId ? sum + args.value : sum, 0n) === quantity
}

export function checkReviewedMint(
  review: CollectCost,
  mint: CollectOrder & Pick<CollectCost, 'mintFee' | 'pricePerToken' | 'saleStart' | 'saleEnd'> & { mintTo: Address },
  wallet: { address?: Address; chainId?: number },
) {
  if (review.shortfall !== 0n || wallet.chainId !== base.id || !wallet.address ||
      !isAddressEqual(wallet.address, review.payer) || !isAddressEqual(mint.payer, review.payer) ||
      !isAddressEqual(mint.mintTo, review.payer) || !isAddressEqual(mint.collection, review.collection) ||
      mint.tokenId !== review.tokenId || mint.quantity !== review.quantity || mint.comment !== review.comment ||
      mint.mintFee !== review.mintFee || mint.pricePerToken !== review.pricePerToken ||
      mint.saleStart !== review.saleStart || mint.saleEnd !== review.saleEnd) {
    throw new Error('The wallet or sale changed. Review Collect again.')
  }
}
