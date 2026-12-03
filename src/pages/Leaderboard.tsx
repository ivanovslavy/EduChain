import { useEffect, useRef, useState, useCallback } from 'react';
import { Interface } from 'ethers';
import { Link, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ArrowRightIcon, UserCircleIcon, SparklesIcon,
} from '@heroicons/react/24/outline';
import { useWeb3 } from '../context/Web3Context';
import PageGate from '../components/PageGate';
import LoadError from '../components/LoadError';
import { ethCall, rpcBatch } from '../lib/batchRpc';
import TrackingContractABI from '../contracts/abis/TrackingContract.json';
import { fmtPoints, fmtEth, parseTier, shorten } from '../lib/format';
import { LeaderboardIcon, Medal } from '../components/icons';

interface Row {
  rank: number;
  address: string;
  points: bigint;
  netWorth: bigint;
  tier: number;
  erc20: number;
  nftPre: number;
  nftCus: number;
  active: boolean;
}

function parseEntry(e: any, rank: number): Row {
  return {
    rank,
    address: e.user ?? e[0],
    points: BigInt(e.totalPoints ?? e[5] ?? 0n),
    netWorth: BigInt(e.netWorthWei ?? e[6] ?? 0n),
    tier: Number(e.tier ?? e[7] ?? 0),
    erc20: Number(e.erc20Whole ?? e[2] ?? 0n),
    nftPre: Number(e.predefinedCount ?? e[3] ?? 0n),
    nftCus: Number(e.customCount ?? e[4] ?? 0n),
    active: !!(e.isCurrentlyWhitelisted ?? e[8]),
  };
}

const TRACKING = new Interface((TrackingContractABI as any).abi);

async function readTracking(address: string, fn: string, args: unknown[]): Promise<any> {
  const [data] = await rpcBatch([ethCall(address, TRACKING.encodeFunctionData(fn, args))]);
  if (!data || data === '0x') throw new Error(`${fn}: no answer`);
  return TRACKING.decodeFunctionResult(fn, data);
}

// The last list that loaded, kept across unmounts (navigation, wallet reconnects). A failed refresh
// shows a banner above it and never replaces it with an empty one.
let lastRanked: Row[] = [];

function LeaderboardInner() {
  const { t } = useTranslation();
  const { lang = 'en' } = useParams();
  const { account, addresses } = useWeb3();
  const [ranked, setRanked] = useState<Row[]>(lastRanked);
  const rows = ranked.slice(0, 10);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const loadId = useRef(0); // last-started-wins
  const [unranked, setUnranked] = useState<Row | null>(null); // my entry when I am not in the list
  const mine = ranked.find((r) => r.address.toLowerCase() === account?.toLowerCase());
  const myRank = mine?.rank ?? null;
  const myEntry = mine ?? (unranked?.address.toLowerCase() === account?.toLowerCase() ? unranked : null);

  const load = useCallback(async () => {
    const myId = ++loadId.current;
    setLoading(true);
    try {
      const all: Row[] = [];
      let start = 0;
      let total = 0;
      const PAGE = 100;
      do {
        const res = await readTracking(addresses.trackingContract, 'getLeaderboardPaginated', [start, PAGE]);
        const entries: any[] = Array.from(res[0] as any);
        total = Number(res[1] ?? entries.length);
        for (const e of entries) all.push(parseEntry(e, 0));
        start += entries.length;
        if (entries.length === 0) break;
      } while (start < total);

      all.sort((a, b) => {
        if (b.points > a.points) return 1;
        if (b.points < a.points) return -1;
        return 0;
      });
      const next: Row[] = all.map((r, i) => ({ ...r, rank: i + 1 }));
      let own: Row | null = null;
      if (account && !next.some((r) => r.address.toLowerCase() === account.toLowerCase())) {
        own = await readTracking(addresses.trackingContract, 'getUserEntry', [account])
          .then((raw) => parseEntry(raw[0], 0)).catch(() => null);
      }
      if (myId !== loadId.current) return;
      lastRanked = next;
      setRanked(next);
      setUnranked(own);
      setLoadError(false);
    } catch (e) {
      console.error('Leaderboard load error', e);
      if (myId === loadId.current) setLoadError(true);
    } finally {
      if (myId === loadId.current) setLoading(false);
    }
  }, [addresses, account]);

  useEffect(() => {
    load();
    const id = setInterval(load, 30000);
    return () => clearInterval(id);
  }, [load]);

  const podium = rows.slice(0, 3);
  const rest = rows.slice(3);
  const myTier = parseTier(myEntry?.tier ?? 0);

  return (
    <>
      <header className="mb-6">
        <h1 className="font-display text-3xl font-semibold mb-1 inline-flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
          <LeaderboardIcon size={28} /> {t('leaderboard.title', 'Leaderboard')}
        </h1>
        <p style={{ color: 'var(--text-secondary)' }}>{t('leaderboard.subtitle', 'Top 10 players, live from on-chain points.')}</p>
      </header>

      {loadError && <LoadError onRetry={load} />}

      <section className="card mb-6 flex flex-wrap items-center gap-4 justify-between">
        <div className="flex items-center gap-3">
          {myEntry && myEntry.tier > 0 ? (
            <Medal rank={myEntry.tier} size={44} />
          ) : (
            <UserCircleIcon className="w-11 h-11" style={{ color: 'var(--text-tertiary)' }} />
          )}
          <div>
            <div className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>{t('leaderboard.you', 'You')}</div>
            <div className="font-display text-xl font-semibold" style={{ color: 'var(--text-primary)' }}>
              {myRank ? `#${myRank}` : t('leaderboard.notRanked', 'Not in top 10')}
            </div>
          </div>
        </div>
        <div>
          <div className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>{t('leaderboard.points', 'Points')}</div>
          <div className="font-display text-2xl font-semibold" style={{ color: 'var(--text-primary)' }}>{fmtPoints(myEntry?.points ?? 0n)}</div>
        </div>
        <div>
          <div className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>{t('leaderboard.tier', 'Tier')}</div>
          <div className="font-display text-xl font-semibold inline-flex items-center gap-2" style={{ color: myTier.color }}>
            <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ background: myTier.color }} />
            {myTier.label}
          </div>
        </div>
        <div>
          <div className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>{t('leaderboard.netWorth', 'Net worth')}</div>
          <div className="font-display text-xl font-semibold" style={{ color: 'var(--text-primary)' }}>{fmtEth(myEntry?.netWorth ?? 0n, 4)} GMB</div>
        </div>
      </section>

      {podium.length > 0 && (
        <section className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-6">
          {[2, 1, 3].map((rank) => {
            const r = podium.find((x) => x.rank === rank);
            if (!r) return <div key={rank} className="card" />;
            const isMe = r.address.toLowerCase() === account?.toLowerCase();
            const tier = parseTier(r.tier);
            return (
              <div key={r.address} className="card text-center flex flex-col items-center" style={isMe ? { borderColor: 'var(--color-accent-eth)' } : undefined}>
                <Medal rank={r.tier} size={48} title={tier.label} />
                <div className="text-xs uppercase tracking-wider mt-2" style={{ color: 'var(--text-tertiary)' }}>#{r.rank}</div>
                <div className="font-mono text-sm mt-1" style={{ color: 'var(--text-primary)' }}>{shorten(r.address)}</div>
                <div className="font-display text-xl font-semibold mt-1" style={{ color: 'var(--text-primary)' }}>{fmtPoints(r.points)} pts</div>
                <div className="inline-flex items-center gap-1.5 text-xs mt-1" style={{ color: tier.color }}>
                  <span className="inline-block w-2 h-2 rounded-full" style={{ background: tier.color }} /> {tier.label}
                </div>
              </div>
            );
          })}
        </section>
      )}

      <section className="card mb-6">
        <h2 className="font-display text-lg font-semibold mb-3" style={{ color: 'var(--text-primary)' }}>{t('leaderboard.fullTop10', 'Top 10')}</h2>
        {loading && rows.length === 0 ? (
          <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>{t('common.loading', 'Loading…')}</div>
        ) : rows.length === 0 ? (
          <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>{t('leaderboard.empty', 'No players yet.')}</div>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border-color)' }}>
            {(rest.length === 0 ? podium : rows).map((r) => (
              <RowView key={r.address} r={r} isMe={r.address.toLowerCase() === account?.toLowerCase()} />
            ))}
          </div>
        )}
      </section>

      <section className="card mb-6">
        <h2 className="font-display text-lg font-semibold mb-3 inline-flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
          <SparklesIcon className="w-5 h-5" /> {t('leaderboard.scoring.title', 'How points work')}
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm mb-3">
          <div className="rounded-lg p-3" style={{ background: 'var(--bg-secondary)' }}>
            <div style={{ color: 'var(--text-tertiary)' }}>{t('leaderboard.scoring.erc20', 'ERC20 token')}</div>
            <div className="font-display font-semibold" style={{ color: 'var(--text-primary)' }}>× 1 pt</div>
          </div>
          <div className="rounded-lg p-3" style={{ background: 'var(--bg-secondary)' }}>
            <div style={{ color: 'var(--text-tertiary)' }}>{t('leaderboard.scoring.predefined', 'Predefined NFT')}</div>
            <div className="font-display font-semibold" style={{ color: 'var(--text-primary)' }}>× 10 pts</div>
          </div>
          <div className="rounded-lg p-3" style={{ background: 'var(--bg-secondary)' }}>
            <div style={{ color: 'var(--text-tertiary)' }}>{t('leaderboard.scoring.custom', 'Custom NFT')}</div>
            <div className="font-display font-semibold" style={{ color: 'var(--text-primary)' }}>× 30 pts</div>
          </div>
        </div>
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
          {t('leaderboard.scoring.example', 'Example: 5 tokens + 2 predefined + 1 custom = 5 + 20 + 30 = 55 pts.')}
        </div>
      </section>

      <Link to={`/${lang}/rankings`} className="btn-flat">
        {t('leaderboard.viewFull', 'View full rankings')} <ArrowRightIcon className="w-4 h-4" />
      </Link>
    </>
  );
}

function RowView({ r, isMe }: { r: Row; isMe: boolean }) {
  const tier = parseTier(r.tier);
  return (
    <div
      className="flex items-center gap-3 py-3"
      style={isMe ? { background: 'color-mix(in srgb, var(--color-accent-eth) 8%, transparent)' } : undefined}
    >
      <div className="w-10 flex items-center justify-center">
        {r.tier > 0 ? (
          <Medal rank={r.tier} size={26} title={tier.label} />
        ) : (
          <span className="font-display font-semibold text-sm" style={{ color: 'var(--text-tertiary)' }}>#{r.rank}</span>
        )}
      </div>
      <div className="w-8 text-center font-display text-xs" style={{ color: 'var(--text-tertiary)' }}>#{r.rank}</div>
      <div className="flex-1 min-w-0">
        <div className="font-mono text-sm truncate" style={{ color: 'var(--text-secondary)' }}>{shorten(r.address)}</div>
        <div className="inline-flex items-center gap-1.5 text-xs mt-0.5" style={{ color: tier.color }}>
          <span className="inline-block w-1.5 h-1.5 rounded-full" style={{ background: tier.color }} /> {tier.label}
        </div>
      </div>
      {isMe && <span className="status-pill success">YOU</span>}
      <div className="text-right">
        <div className="font-display font-semibold" style={{ color: 'var(--text-primary)' }}>{fmtPoints(r.points)} pts</div>
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>{fmtEth(r.netWorth, 3)} GMB</div>
      </div>
    </div>
  );
}

export default function Leaderboard() {
  return (
    <PageGate requires="whitelisted">
      <div className="max-w-5xl mx-auto px-4 py-10">
        <LeaderboardInner />
      </div>
    </PageGate>
  );
}
