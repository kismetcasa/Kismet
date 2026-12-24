// node --experimental-strip-types --import ./scripts/register-ts-alias.mjs scripts/verify-collect-funding.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeAbiParameters, encodeEventTopics, erc1155Abi, zeroAddress, zeroHash, type Address, type TransactionReceipt } from 'viem'
import { base } from 'viem/chains'
import type { SupplySubmissionReview } from '@spicenet-io/spiceflow-ui'
import { checkFunding, checkReviewedMint, delivery, hasCollectMint, type CollectCost } from '../lib/collectFunding.ts'

const payer: Address = '0x1111111111111111111111111111111111111111'
const other: Address = '0x2222222222222222222222222222222222222222'
const collection: Address = '0x3333333333333333333333333333333333333333'
const cost: CollectCost = {
  payer, collection, tokenId: 4n, quantity: 2n, comment: 'collected on kismet',
  pricePerToken: 1000n, mintFee: 17n, reserve: 50n, total: 2084n, balance: 2000n, shortfall: 84n,
  currency: 'eth', saleStart: 1n, saleEnd: 1000n,
}
const context = { chainId: base.id, userAddress: payer, beneficiary: payer, executorAddress: other, destinationToken: zeroAddress }

test('delivery only funds the payer for the reviewed shortfall', () => {
  assert.deepEqual(delivery(cost, 84n, context), [{ to: payer, value: 84n, data: '0x' }])
  for (const amount of [0n, 83n, 85n, cost.total]) assert.throws(() => delivery(cost, amount, context))
  for (const change of [{ beneficiary: other }, { chainId: 1 }, { destinationToken: other }]) {
    assert.throws(() => delivery(cost, 84n, { ...context, ...change }))
  }
})

test('changed terms, spent funds and stale sources cannot authorize funding', () => {
  const asset = { owner: payer, chainId: 1, balance: 100n, location: 'external', _source: 'wallet' }
  const quote = { destinationAmount: cost.shortfall, sourceSpendCap: 99n }
  const review = (a = {}, q = {}) => ({
    selectedAsset: { asset: { ...asset, ...a } }, feeQuote: { ...quote, ...q },
  } as SupplySubmissionReview)
  checkFunding(cost, cost, review())
  const nearlyFunded = { ...cost, balance: cost.total - 1n, shortfall: 1n }
  const covered = { ...nearlyFunded, reserve: cost.reserve - 1n, total: cost.total - 1n, shortfall: 0n }
  assert.throws(() => checkFunding(nearlyFunded, covered, review({}, { destinationAmount: 1n })))
  for (const change of [{ shortfall: 83n }, { reserve: 49n }, { comment: 'changed' }, { balance: 2001n }, { mintFee: 18n }, { pricePerToken: 999n }, { saleEnd: 999n }, { reserve: 51n }]) {
    assert.throws(() => checkFunding(cost, { ...cost, ...change }, review()))
  }
  for (const change of [{ owner: other }, { chainId: base.id }, { balance: 98n }, { balanceStatus: 'stale' }, { location: 'embedded' }]) {
    assert.throws(() => checkFunding(cost, cost, review(change)))
  }
  for (const change of [{ destinationAmount: 83n }, { sourceSpendCap: undefined }, { sourceSpendCap: 0n }]) {
    assert.throws(() => checkFunding(cost, cost, review({}, change)))
  }
})

test('Collect needs a fresh fully funded review for this wallet and edition', () => {
  const ready = { ...cost, balance: cost.total, shortfall: 0n }
  const mint = { ...ready, mintTo: payer }
  const wallet = { address: payer, chainId: base.id }
  checkReviewedMint(ready, mint, wallet)
  assert.throws(() => checkReviewedMint(cost, mint, wallet))
  assert.throws(() => checkReviewedMint(ready, mint, { ...wallet, address: other }))
  assert.throws(() => checkReviewedMint(ready, mint, { ...wallet, chainId: 1 }))
  for (const change of [{ tokenId: 5n }, { quantity: 1n }, { collection: other }, { mintTo: other }, { mintFee: 18n }, { comment: 'changed' }]) {
    assert.throws(() => checkReviewedMint(ready, { ...mint, ...change }, wallet))
  }
})

test('a funding receipt or transfer is never a successful mint', () => {
  const log = (from: Address, value: bigint): TransactionReceipt['logs'][number] => ({
    blockHash: zeroHash, blockNumber: 1n, transactionHash: zeroHash, transactionIndex: 0, logIndex: 0, removed: false,
    address: collection,
    topics: encodeEventTopics({
      abi: erc1155Abi, eventName: 'TransferSingle', args: { operator: payer, from, to: payer },
    }) as TransactionReceipt['logs'][number]['topics'],
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [4n, value]),
  })
  const receipt = { status: 'success' as const, logs: [log(zeroAddress, 2n)] }
  assert(hasCollectMint(receipt, collection, 4n, payer, 2n))
  assert(!hasCollectMint({ ...receipt, status: 'reverted' }, collection, 4n, payer, 2n))
  for (const logs of [[], [log(other, 2n)], [log(zeroAddress, 1n)]]) {
    assert(!hasCollectMint({ ...receipt, logs }, collection, 4n, payer, 2n))
  }
  assert(!hasCollectMint(receipt, other, 4n, payer, 2n))
  assert(!hasCollectMint(receipt, collection, 4n, other, 2n))
  assert(!hasCollectMint(receipt, collection, 5n, payer, 2n))
})
