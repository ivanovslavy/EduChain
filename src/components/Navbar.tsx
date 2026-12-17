import { useEffect, useRef, useState } from 'react';
import { NavLink, useLocation, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Bars3Icon, XMarkIcon, ChevronDownIcon } from '@heroicons/react/24/outline';
import GembaLogo from './GembaLogo';
import WalletButton from './WalletButton';
import ThemeToggle from './ThemeToggle';
import LanguageSwitcher from './LanguageSwitcher';
import { useWeb3 } from '../context/Web3Context';
import {
  HomeIcon, GalleryIcon, ShopIcon, MarketplaceIcon, LeaderboardIcon, ClassroomIcon,
  FaucetIcon, AboutIcon, ContactIcon, AdminIcon, PartnershipIcon, TeachersIcon, CurriculumIcon, DemoIcon, type IconProps, CertificateIcon } from './icons';

type NavIcon = (p: IconProps) => React.ReactElement;
type NavItem = { to: string; label: string; Icon: NavIcon };

/*
 * Layout (2026-11-19): the links used to be absolutely centred with whitespace-nowrap, so with a member
 * wallet (16 items) they slid under the logo on the left and under language / Admin / wallet on the right.
 * Now: an ordinary flex row (logo · links · controls) that cannot overlap; for members the information pages
 * (About, Partnership, For teachers, Curriculum, Contact) sit in a "More" dropdown; and the inline row only
 * appears from a width where it fits — narrower screens get the ☰ menu with every link.
 */
export default function Navbar() {
  const { t } = useTranslation();
  const { lang = 'en' } = useParams();
  const { pathname } = useLocation();
  const { isConnected, correctChain, isWhitelisted, isOwner, isAdmin } = useWeb3();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  const home: NavItem = { to: `/${lang}`, label: t('nav.home', 'Home'), Icon: HomeIcon };
  const demo: NavItem = { to: `/${lang}/demo`, label: t('nav.demo', 'Demo'), Icon: DemoIcon };
  const infoLinks: NavItem[] = [
    { to: `/${lang}/about`, label: t('nav.about', 'About'), Icon: AboutIcon },
    { to: `/${lang}/partnership`, label: t('nav.partnership', 'Partnership'), Icon: PartnershipIcon },
    { to: `/${lang}/teachers`, label: t('nav.teachers', 'For Teachers'), Icon: TeachersIcon },
    { to: `/${lang}/curriculum`, label: t('nav.curriculum', 'Curriculum'), Icon: CurriculumIcon },
    { to: `/${lang}/contact`, label: t('nav.contact', 'Contact'), Icon: ContactIcon },
  ];
  const appLinks: NavItem[] = [
    { to: `/${lang}/gallery`, label: t('nav.gallery', 'Gallery'), Icon: GalleryIcon },
    { to: `/${lang}/shop`, label: t('nav.shop', 'Shop'), Icon: ShopIcon },
    { to: `/${lang}/marketplace`, label: t('nav.marketplace', 'Marketplace'), Icon: MarketplaceIcon },
    { to: `/${lang}/leaderboard`, label: t('nav.leaderboard', 'Leaderboard'), Icon: LeaderboardIcon },
    { to: `/${lang}/classrooms`, label: t('nav.classrooms', 'Classrooms'), Icon: ClassroomIcon },
    { to: `/${lang}/faucet`, label: t('nav.faucet', 'Faucet'), Icon: FaucetIcon },
  ];

  // Member links require a connected wallet ON GembaBlockchain. Role flags now come
  // from publicnode (see publicReader.ts) so they resolve regardless of the
  // wallet's current chain — without this `correctChain` gate, an owner on
  // Mainnet would see the member nav but every gated page would throw
  // WrongChainNotice, making it look like "nothing works".
  const hasMemberAccess = isConnected && correctChain && (isWhitelisted || isAdmin || isOwner);

  // Inline (desktop) row. Members: app pages + Certificates/Admin, information pages in "More".
  // Guests: everything inline, as before.
  const primary: NavItem[] = hasMemberAccess ? [home, demo, ...appLinks] : [home, demo, ...infoLinks];
  // Certificates appear as soon as a wallet is connected on GembaBlockchain — a certificate is
  // for any learner who signs in, not only for whitelisted course members. Same model as the
  // Admin item: pushed in, never sitting in the public array.
  if (isConnected && correctChain) primary.push({ to: `/${lang}/certificates`, label: t('nav.certificates', 'Certificates'), Icon: CertificateIcon });
  if (hasMemberAccess && (isOwner || isAdmin)) primary.push({ to: `/${lang}/admin`, label: t('nav.admin', 'Admin'), Icon: AdminIcon });
  const more: NavItem[] = hasMemberAccess ? infoLinks : [];
  // The ☰ menu lists everything.
  const allLinks: NavItem[] = [...primary, ...more];

  // Inline row only from a width where it fits (static class names — Tailwind must see them).
  const desktopRow = hasMemberAccess ? 'hidden 2xl:flex' : 'hidden xl:flex';
  const burger = hasMemberAccess ? '2xl:hidden' : 'xl:hidden';
  const mobilePanel = hasMemberAccess ? '2xl:hidden' : 'xl:hidden';

  // close the dropdown on navigation, outside click and Escape
  useEffect(() => { setMoreOpen(false); setMobileOpen(false); }, [pathname]);
  useEffect(() => {
    if (!moreOpen) return undefined;
    const onDown = (e: MouseEvent) => { if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMoreOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [moreOpen]);

  const linkStyle = (isActive: boolean) => ({
    color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)',
    fontWeight: isActive ? 600 : 400,
  });
  const moreActive = more.some((l) => pathname.startsWith(l.to));

  return (
    <header
      className="sticky top-0 z-40 backdrop-blur"
      style={{ background: 'color-mix(in srgb, var(--bg-primary) 85%, transparent)', borderBottom: '1px solid var(--border-color)' }}
    >
      <nav className="h-16 px-4 flex items-center gap-4">
        <NavLink to={`/${lang}`} end className="flex items-center gap-2 shrink-0" style={{ color: 'var(--text-primary)' }}>
          <GembaLogo className="w-7 h-7" />
          <span className="font-display font-semibold text-base">EduChain</span>
        </NavLink>

        <div className={`${desktopRow} flex-1 min-w-0 justify-center items-center gap-4 whitespace-nowrap`}>
          {primary.map(({ to, label, Icon }) => (
            <NavLink key={to} to={to} end={to === `/${lang}`} className="text-sm transition-colors inline-flex items-center gap-1.5" style={({ isActive }) => linkStyle(isActive)}>
              <Icon size={14} />
              <span>{label}</span>
            </NavLink>
          ))}
          {more.length > 0 && (
            <div className="relative" ref={moreRef}>
              <button
                type="button"
                className="text-sm transition-colors inline-flex items-center gap-1 cursor-pointer"
                style={{ ...linkStyle(moreActive), background: 'transparent', border: 'none', padding: 0 }}
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen((o) => !o)}
              >
                <span>{t('nav.more', 'More')}</span>
                <ChevronDownIcon className="w-3.5 h-3.5" />
              </button>
              {moreOpen && (
                <div
                  role="menu"
                  className="absolute right-0 mt-3 min-w-[200px] rounded-xl p-1.5 shadow-lg flex flex-col"
                  style={{ background: 'var(--bg-primary)', border: '1px solid var(--border-color)' }}
                >
                  {more.map(({ to, label, Icon }) => (
                    <NavLink key={to} to={to} role="menuitem" className="px-3 py-2 rounded-lg text-sm inline-flex items-center gap-2" style={({ isActive }) => linkStyle(isActive)}>
                      <Icon size={14} />
                      <span>{label}</span>
                    </NavLink>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="ml-auto flex items-center gap-2 shrink-0">
          <div className="hidden sm:flex items-center gap-2">
            <LanguageSwitcher />
            <ThemeToggle />
          </div>
          <WalletButton />
          <button
            type="button"
            className={`${burger} inline-flex items-center justify-center w-9 h-9 rounded-lg`}
            style={{ background: 'transparent', color: 'var(--text-secondary)', border: '1px solid var(--border-color)' }}
            onClick={() => setMobileOpen((o) => !o)}
            aria-label="Menu"
          >
            {mobileOpen ? <XMarkIcon className="w-4 h-4" /> : <Bars3Icon className="w-4 h-4" />}
          </button>
        </div>
      </nav>

      {mobileOpen && (
        <div className={`${mobilePanel} border-t`} style={{ borderColor: 'var(--border-color)', background: 'var(--bg-primary)' }}>
          <div className="max-w-5xl mx-auto px-4 py-3 flex flex-col gap-1">
            {allLinks.map(({ to, label, Icon }) => (
              <NavLink
                key={to}
                to={to}
                end={to === `/${lang}`}
                onClick={() => setMobileOpen(false)}
                className="py-2 text-sm inline-flex items-center gap-2"
                style={({ isActive }) => linkStyle(isActive)}
              >
                <Icon size={14} />
                <span>{label}</span>
              </NavLink>
            ))}
            <div className="flex items-center gap-2 pt-2 border-t" style={{ borderColor: 'var(--border-color)' }}>
              <LanguageSwitcher />
              <ThemeToggle />
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
