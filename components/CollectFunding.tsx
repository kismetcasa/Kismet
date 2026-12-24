'use client'

import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getAccount } from '@wagmi/core'
import { useConfig, usePublicClient } from 'wagmi'
import { base } from 'wagmi/chains'
import { formatEther, isAddressEqual, isHash, zeroAddress } from 'viem'
import {
  getChainIdsByNetwork, SpiceGuestSupply, type BuildActionCallsContext,
} from '@spicenet-io/spiceflow-ui'
import { useEnsureBase } from '@/lib/useEnsureBase'
import { checkFunding, delivery, readCollectCost, type CollectReview, type CollectOrder } from '@/lib/collectFunding'

const chains = getChainIdsByNetwork('mainnet')
const sources = chains.filter((id) => id !== base.id)
const destination = { chainId: base.id, address: zeroAddress, symbol: 'ETH', decimals: 18 }
// Keep Kismet's configured transports and use public RPCs for guest funding.
const rpcOverrides: Record<number, string> = {
  1: process.env.NEXT_PUBLIC_MAINNET_RPC_URL || 'https://ethereum-rpc.publicnode.com',
  56: 'https://bsc-dataseed.bnbchain.org',
  137: 'https://polygon.drpc.org',
  143: 'https://rpc.monad.xyz',
  4114: 'https://rpc.mainnet.citrea.xyz',
  4663: 'https://rpc.mainnet.chain.robinhood.com',
  [base.id]: process.env.NEXT_PUBLIC_BASE_RPC_URL || base.rpcUrls.default.http[0],
  42161: 'https://arb1.arbitrum.io/rpc',
  99901: 'https://rpc.elysium.kinetiq.xyz',
}
const flow = {
  network: 'mainnet' as const,
  appName: 'Kismet',
  apiUrl: 'https://tx-submission-api.spicenet.io',
  supportedChainIds: chains,
  rpcOverrides,
}

interface Props {
  order: CollectOrder
  onCancel: () => void
  onCollect: (cost: CollectReview) => Promise<void>
  collecting: boolean
}

const button = 'border border-line px-3 py-2.5 text-xs uppercase tracking-wider disabled:opacity-50'
const eth = (amount: bigint) => `${formatEther(amount)} ETH`

export default function CollectFunding({ order, onCancel, onCollect, collecting }: Props) {
  const config = useConfig()
  const client = usePublicClient({ chainId: base.id })
  const ensureBase = useEnsureBase()
  const [review, setReview] = useState<CollectReview>()
  const [message, setMessage] = useState('')
  const [checking, setChecking] = useState(false)
  const busy = useRef(false)
  // A wallet prompt or RPC refresh can outlive this form or its comment.
  const generation = useRef(0)
  useLayoutEffect(() => () => { generation.current++ }, [
    order.payer, order.collection, order.tokenId, order.quantity, order.comment,
  ])
  const cost = useQuery({
    queryKey: ['collect-cost', order.payer, order.collection, String(order.tokenId), String(order.quantity), order.comment],
    queryFn: () => readCollectCost(client!, order),
    enabled: !!client && !review && !collecting,
    retry: 1,
    gcTime: 0,
  })
  const current = review ?? cost.data
  const buildActionCalls = useCallback((amount: bigint, ctx: BuildActionCallsContext) => {
    if (!review) throw new Error('Review funding first.')
    return delivery(review, amount, ctx)
  }, [review])

  async function verifyWallet() {
    const { connector, address } = getAccount(config)
    if (!connector || !address || !isAddressEqual(address, order.payer) ||
        (await connector.getAccounts())[0]?.toLowerCase() !== order.payer.toLowerCase() ||
        await connector.getChainId() !== base.id) {
      throw new Error('Reconnect the original wallet on Base.')
    }
  }

  async function proceed() {
    if (busy.current || collecting || !current || !client) return
    const attempt = generation.current
    const isCurrent = () => generation.current === attempt
    busy.current = true
    setChecking(true)
    setMessage('')
    try {
      await ensureBase()
      if (!isCurrent()) return
      const fresh = await cost.refetch({ throwOnError: true })
      await verifyWallet()
      if (!isCurrent()) return
      if (!fresh.data || fresh.data.total !== current.total || fresh.data.shortfall !== current.shortfall ||
          fresh.data.pricePerToken !== current.pricePerToken || fresh.data.mintFee !== current.mintFee ||
          fresh.data.saleStart !== current.saleStart || fresh.data.saleEnd !== current.saleEnd) {
        setMessage('The cost or balance changed. Review the updated amount.')
      } else if (current.shortfall > 0n) {
        setReview({ ...fresh.data, isCurrent })
      } else {
        await onCollect({ ...fresh.data, isCurrent })
      }
    } catch {
      setMessage('Check your wallet and the sale on Base before continuing.')
    } finally {
      busy.current = false
      setChecking(false)
    }
  }

  return (
    <div className="px-5 pb-4 space-y-3 font-mono text-xs">
      <div className="flex items-center justify-between">
        <span className="uppercase tracking-wider">Collect on Base</span>
        <button type="button" disabled={checking || collecting || !!review} className="text-muted hover:text-ink" onClick={onCancel}>Cancel</button>
      </div>
      {!client || cost.isError ? <p role="alert">Unable to verify this paid sale. Check availability on Base.</p>
        : !current ? <p role="status">Checking the sale and mint fee…</p> : (
          <>
            <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 [&_dd]:text-right [&_dd]:break-all">
              <dt>Price × {String(current.quantity)}</dt><dd>{eth(current.pricePerToken * current.quantity)}</dd>
              <dt>Zora fee</dt><dd>{eth(current.mintFee * current.quantity)}</dd>
              <dt>Gas reserve</dt><dd>{eth(current.reserve)}</dd>
              <dt>Total with gas</dt><dd>{eth(current.total)}</dd>
              <dt>Base balance</dt><dd>{eth(current.balance)}</dd>
            </dl>
            {current.shortfall > 0n ? (
              <p>Send {eth(current.shortfall)} to your connected wallet on Base with Spice Flow. Review funding fees next. Collect separately while the sale is available.</p>
            ) : <p>You have enough ETH on Base. Confirm Collect in your wallet to mint.</p>}
            <button type="button" disabled={checking || collecting || !!review || cost.isFetching} className={`${button} w-full`} onClick={proceed}>
              <span className="accent-grad">{collecting ? 'Collecting…' : checking ? 'Checking…' : current.shortfall ? 'Review funding' : 'Collect'}</span>
            </button>
          </>
        )}
      {message && <p role="status">{message}</p>}
      {review && client && (
        <SpiceGuestSupply
          isOpen
          flow={flow}
          actionExecution={{ wallet: 'guest' }}
          actionLabel="Fund wallet"
          destinationToken={destination}
          sourceChains={sources}
          paymentAmount={formatEther(review.shortfall)}
          amountDirection="output"
          amountInputMode="fixed"
          buildActionCalls={buildActionCalls}
          beforeSubmit={async (quote) => {
            checkFunding(review, await readCollectCost(client, order), quote)
            await verifyWallet()
            if (!review.isCurrent()) throw new Error('The Collect form changed. Review funding again.')
          }}
          onSuccess={async (hash) => {
            if (!isHash(hash)) throw new Error('Waiting for the Base funding receipt.')
            const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 })
            const balance = await client.getBalance({ address: order.payer, blockNumber: receipt.blockNumber })
            if (receipt.status !== 'success' || balance < review.total) {
              throw new Error('Check your Base balance before collecting.')
            }
            setMessage('Wallet funded. The artwork has not been minted.')
            await cost.refetch()
          }}
          onClose={() => {
            setReview(undefined)
            void cost.refetch()
          }}
        />
      )}
    </div>
  )
}
