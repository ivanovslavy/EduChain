// Build-time render entry (vite build --ssr). Used only by scripts/prerender.mjs
// to write the real page text and links into dist/<lang>/<section>/index.html so
// every indexable page is readable without JavaScript. Never shipped to browsers.
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { WagmiProvider } from 'wagmi';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from './context/ThemeContext';
import { Web3Provider } from './context/Web3Context';
import { config } from './config/wagmi';
import i18n from './i18n/i18n';
import App from './App';

export const LANGS = ['en', 'bg', 'es'] as const;
// Indexable sections (the sitemap). '' = the language home page.
export const SECTIONS = [
  '', 'about', 'partnership', 'philosophy', 'teachers', 'curriculum', 'demo', 'contact',
  'gallery', 'marketplace', 'shop', 'faucet', 'leaderboard', 'classrooms', 'rankings',
  'certificates', 'verify', 'privacy', 'terms',
];

export function allPaths(): string[] {
  const out: string[] = [];
  for (const l of LANGS) for (const s of SECTIONS) out.push(s ? `/${l}/${s}` : `/${l}`);
  return out;
}

export async function render(pathname: string): Promise<string> {
  const lang = pathname.split('/').filter(Boolean)[0] || 'en';
  await i18n.changeLanguage(lang);
  const queryClient = new QueryClient();
  return renderToString(
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <StaticRouter location={pathname}>
          <ThemeProvider>
            <Web3Provider>
              <App />
            </Web3Provider>
          </ThemeProvider>
        </StaticRouter>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
