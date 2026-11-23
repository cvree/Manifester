import { Suspense, useEffect, type ReactNode } from 'react'
import { Navigate, Route, HashRouter as Router, Routes } from 'react-router'
import { AppShell } from './components/AppShell'
import { Card } from './components/Card'
import { lazyRoute, whenIdle } from './lib/lazyRoute'
import { hasOnboarded } from './lib/onboarding'
import { CreateRoute } from './routes/CreateRoute'
import { LaunchRoute } from './routes/LaunchRoute'
import { PlayerRoute } from './routes/PlayerRoute'
import { LibraryProvider } from './state/LibraryProvider'
import { PreferencesProvider } from './state/PreferencesProvider'
import { SessionProvider } from './state/SessionProvider'
import { StageProvider } from './state/StageProvider'
import { ThemeProvider } from './state/ThemeProvider'

/*
 * The everyday path — open, then the Player or the editor — ships in the first
 * download. Everything else arrives on its own and is warmed while the device
 * is idle; see `lib/lazyRoute.ts`.
 */
const WelcomeRoute = lazyRoute(() =>
  import('./routes/WelcomeRoute').then((m) => ({ default: m.WelcomeRoute })),
)
const LibraryRoute = lazyRoute(() =>
  import('./routes/LibraryRoute').then((m) => ({ default: m.LibraryRoute })),
)
const AboutRoute = lazyRoute(() =>
  import('./routes/AboutRoute').then((m) => ({ default: m.AboutRoute })),
)
const SharedLoopRoute = lazyRoute(() =>
  import('./routes/SharedLoopRoute').then((m) => ({ default: m.SharedLoopRoute })),
)

const DEEP_LINKS: [string, { preload: () => Promise<unknown> }][] = [
  ['#/welcome', WelcomeRoute],
  ['#/library', LibraryRoute],
  ['#/about', AboutRoute],
  ['#/share', SharedLoopRoute],
]

/*
 * Start fetching the screen this visit will open first before React has
 * rendered anything: a link straight to a shared loop or the About page, or the
 * introduction for somebody who has never been through it. Doing this at
 * module scope rather than in an effect overlaps the download with the
 * library loading from storage instead of queueing behind it.
 */
if (typeof window !== 'undefined') {
  const hash = window.location.hash
  const linked = DEEP_LINKS.find(([prefix]) => hash.startsWith(prefix))
  if (linked) void linked[1].preload().catch(() => {})
  else if (!hasOnboarded()) void WelcomeRoute.preload().catch(() => {})
}

function RouteFallback() {
  return (
    <Card level="panel" className="mx-auto mt-8 max-w-md">
      <p className="type-meta py-7 text-center" role="status">
        Opening…
      </p>
    </Card>
  )
}

function Lazy({ children }: { children: ReactNode }) {
  return <Suspense fallback={<RouteFallback />}>{children}</Suspense>
}

export default function App() {
  // Once the first screen is up, fetch the rest so no tab ever waits.
  useEffect(() => {
    whenIdle(() => {
      for (const [, route] of DEEP_LINKS) void route.preload().catch(() => {})
    })
  }, [])

  return (
    <ThemeProvider>
      <PreferencesProvider>
        <LibraryProvider>
          <SessionProvider>
            <StageProvider>
              <Router>
                <Routes>
                  <Route element={<AppShell />}>
                    <Route index element={<LaunchRoute />} />
                    <Route path="/welcome" element={<Lazy><WelcomeRoute /></Lazy>} />
                    <Route path="/create" element={<CreateRoute />} />
                    <Route path="/player" element={<PlayerRoute />} />
                    <Route path="/library" element={<Lazy><LibraryRoute /></Lazy>} />
                    <Route path="/share" element={<Lazy><SharedLoopRoute /></Lazy>} />
                    <Route path="/about" element={<Lazy><AboutRoute /></Lazy>} />
                    <Route path="/saved" element={<Navigate to="/library" replace />} />
                    <Route
                      path="/sounds"
                      element={<Navigate to="/library?show=sounds" replace />}
                    />
                    <Route path="*" element={<LaunchRoute />} />
                  </Route>
                </Routes>
              </Router>
            </StageProvider>
          </SessionProvider>
        </LibraryProvider>
      </PreferencesProvider>
    </ThemeProvider>
  )
}
