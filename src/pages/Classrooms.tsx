// EduChain — classrooms (2026-12-17).
//
// A teacher groups learners' wallets into a classroom; the classroom gets its own ranking next to the
// global leaderboard. The registry (ClassroomRegistry) only stores WHO is in WHICH classroom; the points
// come from the unchanged TrackingContract via getEntriesBatch(members), so a classroom ranking uses the
// very same formula as the global one.
//
// A classroom is a six-digit NUMBER chosen by the contract. There is no name field anywhere — nothing a
// teacher types can put personal data on a public, permanent chain.
//
// Reads go through batchRpc (real failover across our RPCs, like the Leaderboard); writes are signed by
// the user's own wallet through useTxToast.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Contract, Interface, getAddress, isAddress } from 'ethers';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ArrowRightOnRectangleIcon, ArchiveBoxIcon, ArrowUturnLeftIcon, MagnifyingGlassIcon,
  PlusCircleIcon, UserMinusIcon, UserPlusIcon, ArrowsRightLeftIcon, ShieldCheckIcon,
} from '@heroicons/react/24/outline';
import { useWeb3 } from '../context/Web3Context';
import PageGate from '../components/PageGate';
import LoadError from '../components/LoadError';
import { useTxToast } from '../hooks/useTxToast';
import { ethCall, rpcBatch } from '../lib/batchRpc';
import { fmtPoints, parseTier, shorten } from '../lib/format';
import { ClassroomIcon, Medal } from '../components/icons';
import addresses from '../contracts/addresses.json';
import ClassroomRegistryABI from '../contracts/abis/ClassroomRegistry.json';
import TrackingContractABI from '../contracts/abis/TrackingContract.json';

const REGISTRY_ADDR: string = (addresses as Record<string, string>).classroomRegistry ?? '';
const REG = new Interface((ClassroomRegistryABI as any).abi);
const TRK = new Interface((TrackingContractABI as any).abi);
const PAGE = 200; // registry MAX_PAGE
const TRK_BATCH = 100; // TrackingContract MAX_BATCH_VIEW
const ADD_BATCH = 100; // registry MAX_BATCH

interface ClassroomInfo { id: bigint; teacher: string; createdAt: bigint; archived: boolean; memberCount: bigint }
interface Row { address: string; points: bigint; tier: number; active: boolean; rank: number; globalRank: number | null }

const parseView = (v: any): ClassroomInfo => ({
  id: BigInt(v.id ?? v[0]), teacher: String(v.teacher ?? v[1]), createdAt: BigInt(v.createdAt ?? v[2]),
  archived: Boolean(v.archived ?? v[3]), memberCount: BigInt(v.memberCount ?? v[4]),
});
const isSixDigits = (s: string) => /^[1-9]\d{5}$/.test(s.trim());
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** One batched read: [iface, address, fn, args] → decoded result or null on revert. */
async function readMany(calls: Array<[Interface, string, string, unknown[]]>): Promise<(any | null)[]> {
  const raw = await rpcBatch(calls.map(([i, a, fn, args]) => ethCall(a, i.encodeFunctionData(fn, args))));
  return raw.map((d, k) => (d && d !== '0x' ? calls[k][0].decodeFunctionResult(calls[k][2], d) : null));
}

/** Parse a pasted list of wallets: any separator, checksummed, de-duplicated. */
function parseAddressList(text: string) {
  const tokens = text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    if (!isAddress(tok)) { invalid.push(tok); continue; }
    const a = getAddress(tok);
    if (!seen.has(a)) { seen.add(a); valid.push(a); }
  }
  return { valid, invalid };
}

// Global ranking is cached across mounts, like the Leaderboard's list.
let globalRankCache: Map<string, number> | null = null;

async function loadGlobalRanks(tracking: string): Promise<Map<string, number>> {
  const all: { a: string; p: bigint }[] = [];
  let start = 0, total = 0;
  do {
    const [res] = await readMany([[TRK, tracking, 'getLeaderboardPaginated', [start, TRK_BATCH]]]);
    if (!res) throw new Error('leaderboard: no answer');
    const entries: any[] = Array.from(res[0] as any);
    total = Number(res[1] ?? entries.length);
    for (const e of entries) all.push({ a: String(e.user ?? e[0]).toLowerCase(), p: BigInt(e.totalPoints ?? e[5] ?? 0n) });
    start += entries.length;
    if (entries.length === 0) break;
  } while (start < total);
  all.sort((x, y) => (y.p > x.p ? 1 : y.p < x.p ? -1 : 0));
  return new Map(all.map((x, i) => [x.a, i + 1]));
}

function ClassroomsInner() {
  const { t } = useTranslation();
  const { account, addresses: addrs, isOwner, withSigner } = useWeb3();
  const { execute } = useTxToast();
  const [params, setParams] = useSearchParams();
  const selected = params.get('c') ?? '';

  const [lookup, setLookup] = useState(selected);
  const [isTeacher, setIsTeacher] = useState(false);
  const [mine, setMine] = useState<ClassroomInfo[]>([]);
  const [managed, setManaged] = useState<ClassroomInfo[]>([]);
  const [room, setRoom] = useState<ClassroomInfo | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toAdd, setToAdd] = useState('');
  const [toRemove, setToRemove] = useState<Set<string>>(new Set());
  const [newTeacher, setNewTeacher] = useState('');
  const loadId = useRef(0);

  const parsed = useMemo(() => parseAddressList(toAdd), [toAdd]);
  const registry = useMemo(() => (REGISTRY_ADDR ? new Contract(REGISTRY_ADDR, REG) : null), []);
  const signed = () => withSigner(registry as Contract);

  /** My classrooms (as a learner and as a teacher) + my teacher flag. */
  const loadMine = useCallback(async () => {
    if (!REGISTRY_ADDR || !account) return;
    const [asMember, asTeacher, teacherFlag] = await readMany([
      [REG, REGISTRY_ADDR, 'classroomsOf', [account, 0, PAGE]],
      [REG, REGISTRY_ADDR, 'classroomsOfTeacher', [account, 0, PAGE]],
      [REG, REGISTRY_ADDR, 'isTeacher', [account]],
    ]);
    setMine(asMember ? Array.from(asMember[0] as any).map(parseView) : []);
    setManaged(asTeacher ? Array.from(asTeacher[0] as any).map(parseView) : []);
    setIsTeacher(Boolean(teacherFlag?.[0]));
  }, [account]);

  /** The selected classroom: summary, members, their points, the class ranking and global ranks. */
  const loadRoom = useCallback(async () => {
    const myId = ++loadId.current;
    if (!REGISTRY_ADDR || !isSixDigits(selected)) { setRoom(null); setRows([]); setNotFound(false); return; }
    setLoading(true);
    try {
      const id = BigInt(selected);
      const [exists] = await readMany([[REG, REGISTRY_ADDR, 'classroomExists', [id]]]);
      if (!exists?.[0]) { if (myId === loadId.current) { setRoom(null); setRows([]); setNotFound(true); setLoadError(false); } return; }
      const [info, membersRes, manage] = await readMany([
        [REG, REGISTRY_ADDR, 'getClassroom', [id]],
        [REG, REGISTRY_ADDR, 'getMembers', [id, 0, PAGE]],
        [REG, REGISTRY_ADDR, 'canManage', [id, account ?? '0x0000000000000000000000000000000000000000']],
      ]);
      if (!info || !membersRes) throw new Error('classroom: no answer');
      const members: string[] = Array.from(membersRes[0] as any).map(String);
      const entries: any[] = [];
      for (let i = 0; i < members.length; i += TRK_BATCH) {
        const [res] = await readMany([[TRK, addrs.trackingContract, 'getEntriesBatch', [members.slice(i, i + TRK_BATCH)]]]);
        if (!res) throw new Error('points: no answer');
        entries.push(...Array.from(res[0] as any));
      }
      if (!globalRankCache) globalRankCache = await loadGlobalRanks(addrs.trackingContract);
      const ranks = globalRankCache;
      const list: Row[] = entries.map((e) => ({
        address: String(e.user ?? e[0]),
        points: BigInt(e.totalPoints ?? e[5] ?? 0n),
        tier: Number(e.tier ?? e[7] ?? 0),
        active: Boolean(e.isCurrentlyWhitelisted ?? e[8]),
        rank: 0,
        globalRank: ranks.get(String(e.user ?? e[0]).toLowerCase()) ?? null,
      }));
      list.sort((a, b) => (b.points > a.points ? 1 : b.points < a.points ? -1 : 0));
      list.forEach((r, i) => { r.rank = i + 1; });
      if (myId !== loadId.current) return;
      setRoom(parseView(info[0]));
      setRows(list);
      setCanManage(Boolean(manage?.[0]));
      setNotFound(false);
      setLoadError(false);
    } catch (e) {
      console.error('Classroom load error', e);
      if (myId === loadId.current) setLoadError(true);
    } finally {
      if (myId === loadId.current) setLoading(false);
    }
  }, [selected, account, addrs.trackingContract]);

  useEffect(() => { loadMine().catch((e) => console.error('Classrooms (mine) load error', e)); }, [loadMine]);
  useEffect(() => {
    loadRoom();
    const id = setInterval(() => { globalRankCache = null; loadRoom(); }, 30000);
    return () => clearInterval(id);
  }, [loadRoom]);
  useEffect(() => { setToRemove(new Set()); setToAdd(''); setNewTeacher(''); }, [selected]);

  const open = (id: string | bigint) => { const s = String(id); setLookup(s); setParams(s ? { c: s } : {}); };
  const refreshAll = async () => { globalRankCache = null; await Promise.all([loadMine(), loadRoom()]); };

  // ── writes ───────────────────────────────────────────────────────────────────────────────────────
  const createClassroom = async () => {
    setBusy(true);
    try {
      const reg = signed();
      const receipt = await execute(() => reg.createClassroom(), {
        pending: t('classrooms.tx.creating', 'Creating the classroom…'), success: t('classrooms.tx.created', 'Classroom created'),
      });
      let createdId: bigint | null = null;
      for (const log of receipt?.logs ?? []) {
        try { const ev = REG.parseLog(log); if (ev?.name === 'ClassroomCreated') createdId = BigInt(ev.args.id); } catch { /* other logs */ }
      }
      if (createdId) { await loadMine(); open(createdId); }
    } finally { setBusy(false); }
  };

  const addMembers = async () => {
    if (!room || parsed.valid.length === 0) return;
    setBusy(true);
    try {
      const reg = signed();
      for (let i = 0; i < parsed.valid.length; i += ADD_BATCH) {
        const chunk = parsed.valid.slice(i, i + ADD_BATCH);
        const ok = await execute(() => reg.addMembers(room.id, chunk), {
          pending: t('classrooms.tx.adding', 'Adding learners…'), success: t('classrooms.tx.added', 'Learners added'),
        });
        if (!ok) break;
      }
      setToAdd('');
      await refreshAll();
    } finally { setBusy(false); }
  };

  const removeSelected = async () => {
    if (!room || toRemove.size === 0) return;
    setBusy(true);
    try {
      const list = [...toRemove];
      const reg = signed();
      for (let i = 0; i < list.length; i += ADD_BATCH) {
        const ok = await execute(() => reg.removeMembers(room.id, list.slice(i, i + ADD_BATCH)), {
          pending: t('classrooms.tx.removing', 'Removing learners…'), success: t('classrooms.tx.removed', 'Learners removed'),
        });
        if (!ok) break;
      }
      setToRemove(new Set());
      await refreshAll();
    } finally { setBusy(false); }
  };

  const simple = async (fn: 'archiveClassroom' | 'unarchiveClassroom' | 'leaveClassroom', pending: string, success: string) => {
    if (!room) return;
    setBusy(true);
    try {
      const ok = await execute(() => signed()[fn](room.id), { pending, success });
      if (ok) await refreshAll();
    } finally { setBusy(false); }
  };

  const transfer = async () => {
    if (!room || !isAddress(newTeacher.trim())) return;
    setBusy(true);
    try {
      const ok = await execute(() => signed().transferClassroom(room.id, getAddress(newTeacher.trim())), {
        pending: t('classrooms.tx.transferring', 'Handing the classroom over…'), success: t('classrooms.tx.transferred', 'Classroom handed over'),
      });
      if (ok) { setNewTeacher(''); await refreshAll(); }
    } finally { setBusy(false); }
  };

  const amMember = rows.some((r) => same(r.address, account));
  const showTeacherTools = isTeacher || isOwner;

  if (!REGISTRY_ADDR) {
    return (
      <div className="card">
        <p style={{ color: 'var(--text-secondary)' }}>{t('classrooms.notDeployed', 'Classrooms are not available yet.')}</p>
      </div>
    );
  }

  return (
    <>
      <header className="mb-6">
        <h1 className="font-display text-3xl font-semibold mb-1 inline-flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
          <ClassroomIcon size={28} /> {t('classrooms.title', 'Classrooms')}
        </h1>
        <p style={{ color: 'var(--text-secondary)' }}>
          {t('classrooms.subtitle', 'A ranking for your own class, next to the global leaderboard. Same points, same formula.')}
        </p>
      </header>

      <section className="card mb-6">
        <div className="flex flex-wrap items-end gap-3">
          <label className="flex-1 min-w-[12rem]">
            <span className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>
              {t('classrooms.lookup.label', 'Classroom number')}
            </span>
            <input
              className="form-input w-full font-mono mt-1"
              inputMode="numeric"
              maxLength={6}
              data-testid="cls-lookup"
              placeholder="123456"
              value={lookup}
              onChange={(e) => setLookup(e.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={(e) => { if (e.key === 'Enter' && isSixDigits(lookup)) open(lookup); }}
            />
          </label>
          <button data-testid="cls-open" className="btn-flat primary" disabled={!isSixDigits(lookup)} onClick={() => open(lookup)}>
            <MagnifyingGlassIcon className="w-4 h-4" /> {t('classrooms.lookup.open', 'Open')}
          </button>
        </div>
        <p className="text-xs mt-3 inline-flex items-center gap-1.5" style={{ color: 'var(--text-tertiary)' }}>
          <ShieldCheckIcon className="w-4 h-4" />
          {t('classrooms.privacy', 'A classroom is only a number. No names are stored on the blockchain — only wallet addresses.')}
        </p>
      </section>

      {mine.length > 0 && (
        <section className="card mb-6">
          <h2 className="font-display text-lg font-semibold mb-3" style={{ color: 'var(--text-primary)' }}>
            {t('classrooms.mine', 'My classrooms')}
          </h2>
          <RoomChips rooms={mine} selected={selected} onOpen={open} t={t} />
        </section>
      )}

      {showTeacherTools && (
        <section className="card mb-6">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <h2 className="font-display text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
              {t('classrooms.teacher.title', 'Classrooms I manage')}
            </h2>
            {isTeacher && (
              <button data-testid="cls-create" className="btn-flat primary" disabled={busy} onClick={createClassroom}>
                <PlusCircleIcon className="w-4 h-4" /> {t('classrooms.teacher.create', 'New classroom')}
              </button>
            )}
          </div>
          {managed.length > 0 ? (
            <RoomChips rooms={managed} selected={selected} onOpen={open} t={t} />
          ) : (
            <p className="text-sm" style={{ color: 'var(--text-tertiary)' }}>
              {isTeacher
                ? t('classrooms.teacher.none', 'You have no classrooms yet. Create one — the contract gives it a six-digit number.')
                : t('classrooms.teacher.ownerNote', 'As the owner you can moderate any classroom: open it by its number.')}
            </p>
          )}
        </section>
      )}

      {loadError && <LoadError onRetry={loadRoom} />}

      {notFound && (
        <section className="card mb-6">
          <p style={{ color: 'var(--text-secondary)' }}>{t('classrooms.notFound', 'There is no classroom with this number.')}</p>
        </section>
      )}

      {room && (
        <>
          <section className="card mb-6 flex flex-wrap items-center gap-6 justify-between">
            <div>
              <div className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>{t('classrooms.room.number', 'Classroom')}</div>
              <div data-testid="cls-number" className="font-display text-3xl font-semibold font-mono" style={{ color: 'var(--text-primary)' }}>{room.id.toString()}</div>
            </div>
            <div>
              <div className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>{t('classrooms.room.learners', 'Learners')}</div>
              <div className="font-display text-xl font-semibold" style={{ color: 'var(--text-primary)' }}>{room.memberCount.toString()}</div>
            </div>
            <div>
              <div className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>{t('classrooms.room.teacher', 'Teacher')}</div>
              <div className="font-mono text-sm" style={{ color: 'var(--text-primary)' }}>{shorten(room.teacher)}</div>
            </div>
            <div>
              <div className="text-xs uppercase tracking-wider" style={{ color: 'var(--text-tertiary)' }}>{t('classrooms.room.status', 'Status')}</div>
              <span className={`status-pill ${room.archived ? 'warn' : 'success'}`}>
                {room.archived ? t('classrooms.room.archived', 'Archived') : t('classrooms.room.active', 'Active')}
              </span>
            </div>
            {amMember && (
              <button
                data-testid="cls-leave"
                className="btn-flat"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t('classrooms.leave.confirm', 'Leave this classroom? Only the teacher can add you back.')))
                    simple('leaveClassroom', t('classrooms.tx.leaving', 'Leaving the classroom…'), t('classrooms.tx.left', 'You left the classroom'));
                }}
              >
                <ArrowRightOnRectangleIcon className="w-4 h-4" /> {t('classrooms.leave.button', 'Leave classroom')}
              </button>
            )}
          </section>

          <section className="card mb-6">
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
              <h2 className="font-display text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
                {t('classrooms.ranking.title', 'Classroom ranking')}
              </h2>
              {canManage && toRemove.size > 0 && (
                <button data-testid="cls-remove" className="btn-flat" disabled={busy} onClick={removeSelected}>
                  <UserMinusIcon className="w-4 h-4" /> {t('classrooms.manage.removeSelected', 'Remove selected')} ({toRemove.size})
                </button>
              )}
            </div>
            {loading && rows.length === 0 ? (
              <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>{t('common.loading', 'Loading…')}</div>
            ) : rows.length === 0 ? (
              <div className="text-sm" style={{ color: 'var(--text-tertiary)' }}>{t('classrooms.ranking.empty', 'No learners in this classroom yet.')}</div>
            ) : (
              <div className="divide-y" style={{ borderColor: 'var(--border-color)' }}>
                {rows.map((r) => (
                  <RankRow
                    key={r.address}
                    r={r}
                    isMe={same(r.address, account)}
                    selectable={canManage}
                    checked={toRemove.has(r.address)}
                    onToggle={() => setToRemove((s) => { const n = new Set(s); if (n.has(r.address)) n.delete(r.address); else n.add(r.address); return n; })}
                    t={t}
                  />
                ))}
              </div>
            )}
          </section>

          {canManage && (
            <section data-testid="cls-manage" className="card mb-6">
              <h2 className="font-display text-lg font-semibold mb-3" style={{ color: 'var(--text-primary)' }}>
                {t('classrooms.manage.title', 'Manage this classroom')}
              </h2>

              {!room.archived && (
                <div className="mb-5">
                  <label className="block">
                    <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                      {t('classrooms.manage.addLabel', 'Learners’ wallet addresses — one per line, or separated by commas or spaces')}
                    </span>
                    <textarea
                      className="form-input w-full font-mono text-sm mt-1"
                      rows={5}
                      data-testid="cls-add-text"
                      placeholder={'0x…\n0x…'}
                      value={toAdd}
                      onChange={(e) => setToAdd(e.target.value)}
                    />
                  </label>
                  <div className="flex flex-wrap items-center gap-3 mt-2">
                    <button data-testid="cls-add" className="btn-flat primary" disabled={busy || parsed.valid.length === 0} onClick={addMembers}>
                      <UserPlusIcon className="w-4 h-4" /> {t('classrooms.manage.add', 'Add to classroom')} ({parsed.valid.length})
                    </button>
                    {parsed.invalid.length > 0 && (
                      <span className="text-xs" style={{ color: 'var(--color-error, #dc2626)' }}>
                        {t('classrooms.manage.invalid', 'Not wallet addresses (ignored)')}: {parsed.invalid.slice(0, 3).join(', ')}{parsed.invalid.length > 3 ? '…' : ''}
                      </span>
                    )}
                  </div>
                  <p className="text-xs mt-2" style={{ color: 'var(--text-tertiary)' }}>
                    {t('classrooms.manage.addNote', 'Only whitelisted learners are added; others are skipped. At most 200 learners per classroom, up to 100 per transaction.')}
                  </p>
                </div>
              )}

              <div className="flex flex-wrap gap-3 mb-5">
                {room.archived ? (
                  <button data-testid="cls-unarchive" className="btn-flat" disabled={busy}
                    onClick={() => simple('unarchiveClassroom', t('classrooms.tx.unarchiving', 'Reopening…'), t('classrooms.tx.unarchived', 'Classroom reopened'))}>
                    <ArrowUturnLeftIcon className="w-4 h-4" /> {t('classrooms.manage.unarchive', 'Reopen classroom')}
                  </button>
                ) : (
                  <button data-testid="cls-archive" className="btn-flat" disabled={busy}
                    onClick={() => simple('archiveClassroom', t('classrooms.tx.archiving', 'Archiving…'), t('classrooms.tx.archivedDone', 'Classroom archived'))}>
                    <ArchiveBoxIcon className="w-4 h-4" /> {t('classrooms.manage.archive', 'Archive classroom')}
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-end gap-3">
                <label className="flex-1 min-w-[16rem]">
                  <span className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                    {t('classrooms.manage.transferLabel', 'Hand over to another teacher (their wallet address)')}
                  </span>
                  <input className="form-input w-full font-mono text-sm mt-1" placeholder="0x…" value={newTeacher} onChange={(e) => setNewTeacher(e.target.value)} />
                </label>
                <button className="btn-flat" disabled={busy || !isAddress(newTeacher.trim())} onClick={transfer}>
                  <ArrowsRightLeftIcon className="w-4 h-4" /> {t('classrooms.manage.transfer', 'Hand over')}
                </button>
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}

function RoomChips({ rooms, selected, onOpen, t }: { rooms: ClassroomInfo[]; selected: string; onOpen: (id: bigint) => void; t: (k: string, f: string) => string }) {
  return (
    <div className="flex flex-wrap gap-2">
      {rooms.map((r) => {
        const active = selected === r.id.toString();
        return (
          <button
            key={r.id.toString()}
            onClick={() => onOpen(r.id)}
            data-testid={`cls-chip-${r.id.toString()}`}
            className="rounded-lg px-3 py-2 text-left border"
            style={{
              background: active ? 'color-mix(in srgb, var(--color-primary) 12%, transparent)' : 'var(--bg-secondary)',
              borderColor: active ? 'var(--color-primary)' : 'var(--border-color)',
            }}
          >
            <div className="font-mono font-semibold" style={{ color: 'var(--text-primary)' }}>{r.id.toString()}</div>
            <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
              {r.memberCount.toString()} {t('classrooms.room.learnersShort', 'learners')}
              {r.archived ? ` · ${t('classrooms.room.archived', 'Archived')}` : ''}
            </div>
          </button>
        );
      })}
    </div>
  );
}

function RankRow({ r, isMe, selectable, checked, onToggle, t }: {
  r: Row; isMe: boolean; selectable: boolean; checked: boolean; onToggle: () => void; t: (k: string, f: string) => string;
}) {
  const tier = parseTier(r.tier);
  return (
    <div
      data-testid="cls-row"
      data-address={r.address}
      data-points={r.points.toString()}
      className="flex items-center gap-3 py-3"
      style={isMe ? { background: 'color-mix(in srgb, var(--color-accent-eth) 8%, transparent)' } : undefined}
    >
      {selectable && (
        <input type="checkbox" checked={checked} onChange={onToggle} aria-label={t('classrooms.manage.select', 'Select')} />
      )}
      <div className="w-10 flex items-center justify-center">
        {r.tier > 0 ? <Medal rank={r.tier} size={26} title={tier.label} /> : null}
      </div>
      <div className="w-8 text-center font-display text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>#{r.rank}</div>
      <div className="flex-1 min-w-0">
        <div className="font-mono text-sm truncate" style={{ color: 'var(--text-secondary)' }}>{shorten(r.address)}</div>
        <div className="inline-flex items-center gap-1.5 text-xs mt-0.5" style={{ color: tier.color }}>
          <span className="inline-block w-1.5 h-1.5 rounded-full" style={{ background: tier.color }} /> {tier.label}
          {!r.active && <span style={{ color: 'var(--text-tertiary)' }}> · {t('classrooms.ranking.inactive', 'not whitelisted')}</span>}
        </div>
      </div>
      {isMe && <span className="status-pill success">{t('leaderboard.you', 'You')}</span>}
      <div className="text-right">
        <div className="font-display font-semibold" style={{ color: 'var(--text-primary)' }}>{fmtPoints(r.points)} pts</div>
        <div className="text-xs" style={{ color: 'var(--text-tertiary)' }}>
          {t('classrooms.ranking.global', 'Global')} {r.globalRank ? `#${r.globalRank}` : '—'}
        </div>
      </div>
    </div>
  );
}

export default function Classrooms() {
  return (
    <PageGate requires="whitelisted">
      <div className="max-w-5xl mx-auto px-4 py-10">
        <ClassroomsInner />
      </div>
    </PageGate>
  );
}
