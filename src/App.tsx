import { QueryClientProvider } from "@tanstack/react-query";
import * as RTooltip from "@radix-ui/react-tooltip";
import { lazy, Suspense, useEffect } from "react";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { Toaster } from "sonner";
import { setUnauthorizedHandler } from "./lib/api";
import { queryClient, useConfig, useMeOptional } from "./lib/queries";
import { Spinner } from "./components/ui";
import { AppShell } from "./components/AppShell";
import { LoginPage, SetupPage, DevicePage, ConsentPage, ChangePasswordPage } from "./pages/auth";
import { MyFilesPage, SpacePage, NodePage } from "./pages/browse";

const named = <M extends Record<string, unknown>, K extends keyof M>(load: () => Promise<M>, key: K) =>
  lazy(() => load().then((m) => ({ default: m[key] as React.ComponentType<any> })));
const RecentPage = named(() => import("./pages/lists"), "RecentPage");
const SharedPage = named(() => import("./pages/lists"), "SharedPage");
const TrashPage = named(() => import("./pages/lists"), "TrashPage");
const SearchPage = named(() => import("./pages/search"), "SearchPage");
const GroupsPage = named(() => import("./pages/groups"), "GroupsPage");
const GroupPage = named(() => import("./pages/groups"), "GroupPage");
const PublicListPage = named(() => import("./pages/public"), "PublicListPage");
const PublicNodePage = named(() => import("./pages/public"), "PublicNodePage");
const SettingsPage = named(() => import("./pages/settings"), "SettingsPage");
const TokensPage = named(() => import("./pages/settings"), "TokensPage");
const AppsPage = named(() => import("./pages/settings"), "AppsPage");
const ConnectPage = named(() => import("./pages/connect"), "ConnectPage");
const AdminUsersPage = named(() => import("./pages/admin"), "AdminUsersPage");
const AdminGroupsPage = named(() => import("./pages/admin"), "AdminGroupsPage");
const AdminAuthPage = named(() => import("./pages/admin"), "AdminAuthPage");
const AdminSettingsPage = named(() => import("./pages/admin"), "AdminSettingsPage");
const AdminSpacesPage = named(() => import("./pages/admin"), "AdminSpacesPage");
const AdminAuditPage = named(() => import("./pages/admin"), "AdminAuditPage");

function loginPath(loc: { pathname: string; search: string }) {
  return `/login?returnTo=${encodeURIComponent(loc.pathname + loc.search)}`;
}

function UnauthorizedRedirect() {
  const navigate = useNavigate();
  useEffect(() => {
    setUnauthorizedHandler(() => {
      const loc = window.location;
      if (loc.pathname.startsWith("/login") || loc.pathname.startsWith("/setup") || loc.pathname.startsWith("/p/") || loc.pathname === "/public") return;
      queryClient.setQueryData(["me"], null);
      navigate(loginPath(loc), { replace: true });
    }, () => {
      const loc = window.location;
      if (loc.pathname.startsWith("/change-password")) return;
      queryClient.invalidateQueries({ queryKey: ["me"] });
      navigate(`/change-password?returnTo=${encodeURIComponent(loc.pathname + loc.search)}`, { replace: true });
    });
  }, [navigate]);
  return null;
}

export function FullPageSpinner() {
  return (
    <div className="flex h-full items-center justify-center">
      <Spinner className="size-7" />
    </div>
  );
}

/** Requires a signed-in user; redirects to /setup or /login. */
function RequireAuth() {
  const config = useConfig();
  const me = useMeOptional();
  const loc = useLocation();
  if (config.isLoading || me.isLoading) return <FullPageSpinner />;
  if (config.data?.needsSetup) return <Navigate to="/setup" replace />;
  if (!me.data) return <Navigate to={loginPath(loc)} replace />;
  if (me.data.user.mustChangePassword) return <Navigate to={`/change-password?returnTo=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  return <Outlet />;
}

function RequireAdmin() {
  const me = useMeOptional();
  if (me.data?.user.role !== "admin") return <Navigate to="/files" replace />;
  return <Outlet />;
}

/** /public works signed out; inside the shell when signed in. */
function PublicListRoute() {
  const me = useMeOptional();
  if (me.isLoading) return <FullPageSpinner />;
  if (me.data) return <AppShell><PublicListPage /></AppShell>;
  return <PublicListPage standalone />;
}

function Root() {
  const config = useConfig();
  const me = useMeOptional();
  if (config.isLoading || me.isLoading) return <FullPageSpinner />;
  if (config.data?.needsSetup) return <Navigate to="/setup" replace />;
  return <Navigate to={me.data ? "/files" : "/login"} replace />;
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <RTooltip.Provider>
        <BrowserRouter>
          <UnauthorizedRedirect />
          <Suspense fallback={<FullPageSpinner />}>
          <Routes>
            <Route path="/" element={<Root />} />
            <Route path="/setup" element={<SetupPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/device" element={<DevicePage />} />
            <Route path="/oauth/consent" element={<ConsentPage />} />
            <Route path="/change-password" element={<ChangePasswordPage />} />
            <Route path="/public" element={<PublicListRoute />} />
            <Route path="/p/:nodeId" element={<PublicNodePage />} />
            <Route element={<RequireAuth />}>
              <Route
                element={
                  <AppShell>
                    <Outlet />
                  </AppShell>
                }
              >
                <Route path="/files" element={<MyFilesPage />} />
                <Route path="/spaces/:spaceId" element={<SpacePage />} />
                <Route path="/f/:nodeId" element={<NodePage />} />
                <Route path="/recent" element={<RecentPage />} />
                <Route path="/shared" element={<SharedPage />} />
                <Route path="/search" element={<SearchPage />} />
                <Route path="/trash" element={<TrashPage />} />
                <Route path="/groups" element={<GroupsPage />} />
                <Route path="/groups/:slug" element={<GroupPage />} />
                <Route path="/settings" element={<SettingsPage />} />
                <Route path="/settings/tokens" element={<TokensPage />} />
                <Route path="/settings/apps" element={<AppsPage />} />
                <Route path="/connect" element={<ConnectPage />} />
                <Route element={<RequireAdmin />}>
                  <Route path="/admin" element={<AdminUsersPage />} />
                  <Route path="/admin/groups" element={<AdminGroupsPage />} />
                  <Route path="/admin/auth" element={<AdminAuthPage />} />
                  <Route path="/admin/settings" element={<AdminSettingsPage />} />
                  <Route path="/admin/spaces" element={<AdminSpacesPage />} />
                  <Route path="/admin/audit" element={<AdminAuditPage />} />
                </Route>
                <Route path="*" element={<NotFound />} />
              </Route>
            </Route>
          </Routes>
          </Suspense>
        </BrowserRouter>
        <Toaster position="bottom-center" richColors closeButton />
      </RTooltip.Provider>
    </QueryClientProvider>
  );
}

function NotFound() {
  return (
    <div className="p-10 text-center">
      <h1 className="text-xl font-semibold">Page not found</h1>
      <a href="/files" className="mt-2 inline-block text-accent underline">
        Go to My files
      </a>
    </div>
  );
}
