import { useQueryClient } from "@tanstack/react-query";
import { Clock, Cloud, FolderClosed, Globe, HardDrive, LogOut, Menu as MenuIcon, Plug, Search, Settings, Shield, Trash2, Users, UsersRound, X } from "lucide-react";
import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { NavLink, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { PRODUCT_NAME } from "../../shared/brand";
import { api } from "../lib/api";
import { cn, formatBytes } from "../lib/format";
import { useConfig, useInvalidateFiles, useMeOptional, useSpaces } from "../lib/queries";
import { configureUploads } from "../lib/uploads";
import { Avatar, Spinner, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "./ui";
import { UploadPanel } from "./UploadPanel";

function NavItem({ to, icon, children, end }: { to: string; icon: ReactNode; children: ReactNode; end?: boolean }) {
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        cn(
          "flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-sm text-fg2 hover:bg-hover hover:text-fg [&_svg]:size-4 [&_svg]:shrink-0",
          isActive && "bg-selected font-medium text-accent hover:bg-selected hover:text-accent",
        )
      }
    >
      {icon}
      <span className="truncate">{children}</span>
    </NavLink>
  );
}

function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const me = useMeOptional().data!;
  const spaces = useSpaces();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const personal = spaces.data?.find((s) => s.kind === "personal");
  const groups = me.groups;
  return (
    <nav className="flex h-full flex-col" aria-label="Main" onClick={(e) => (e.target as HTMLElement).closest("a") && onNavigate?.()}>
      <div className="flex h-14 items-center gap-2 px-4">
        <span className="flex size-7 items-center justify-center rounded-lg bg-accent-solid text-white">
          <Cloud className="size-4" />
        </span>
        <span className="text-[15px] font-semibold tracking-tight">{PRODUCT_NAME}</span>
      </div>
      <div className="flex-1 space-y-5 overflow-y-auto px-3 py-2">
        <div className="space-y-0.5">
          <NavItem to="/files" icon={<HardDrive />}>
            My files
          </NavItem>
          <NavItem to="/recent" icon={<Clock />}>
            Recent
          </NavItem>
          <NavItem to="/shared" icon={<Users />}>
            Shared with me
          </NavItem>
          <NavItem to="/public" icon={<Globe />}>
            Public
          </NavItem>
          <NavItem to="/trash" icon={<Trash2 />}>
            Trash
          </NavItem>
        </div>
        <div>
          <div className="flex items-center justify-between px-2.5 pb-1">
            <NavLink to="/groups" end className="text-xs font-semibold tracking-wide text-muted uppercase hover:text-fg">
              Groups
            </NavLink>
          </div>
          <div className="space-y-0.5">
            {groups.length === 0 && (
              <NavItem to="/groups" end icon={<UsersRound />}>
                All groups
              </NavItem>
            )}
            {groups.map((g) => (
              <NavItem key={g.id} to={`/groups/${g.slug}`} icon={<FolderClosed />}>
                {g.name}
              </NavItem>
            ))}
          </div>
        </div>
      </div>
      {personal && personal.quotaBytes !== null && (
        <div className="px-5 pb-2 text-xs text-muted">
          <div className="mb-1 h-1.5 overflow-hidden rounded-full bg-hover">
            <div className="h-full bg-accent-solid" style={{ width: `${Math.min(100, (personal.usedBytes / personal.quotaBytes) * 100)}%` }} />
          </div>
          {formatBytes(personal.usedBytes)} of {formatBytes(personal.quotaBytes)} used
        </div>
      )}
      {personal && personal.quotaBytes === null && <div className="px-5 pb-2 text-xs text-muted">{formatBytes(personal.usedBytes)} used</div>}
      <div className="border-t border-line p-2">
        <Menu>
          <MenuTrigger asChild>
            <button className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left hover:bg-hover" aria-label="Account menu">
              <Avatar name={me.user.name} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{me.user.name}</span>
                <span className="block truncate text-xs text-muted">{me.user.email ?? me.user.handle}</span>
              </span>
            </button>
          </MenuTrigger>
          <MenuContent align="start" className="w-60">
            <MenuLabel>Signed in as {me.user.email ?? me.user.handle}</MenuLabel>
            <MenuItem icon={<Settings />} onSelect={() => { onNavigate?.(); navigate("/settings"); }}>
              Settings
            </MenuItem>
            <MenuItem icon={<Plug />} onSelect={() => { onNavigate?.(); navigate("/connect"); }}>
              Connect CLI &amp; MCP
            </MenuItem>
            {me.user.role === "admin" && (
              <MenuItem icon={<Shield />} onSelect={() => { onNavigate?.(); navigate("/admin"); }}>
                Administration
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem
              icon={<LogOut />}
              onSelect={async () => {
                await api.post("/api/auth/logout").catch(() => {});
                qc.clear();
                window.location.href = "/login";
              }}
            >
              Sign out
            </MenuItem>
          </MenuContent>
        </Menu>
      </div>
    </nav>
  );
}

function GlobalSearch() {
  const navigate = useNavigate();
  const loc = useLocation();
  const [params] = useSearchParams();
  const onSearch = loc.pathname === "/search";
  const [value, setValue] = useState(onSearch ? (params.get("q") ?? "") : "");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!onSearch) setValue("");
  }, [onSearch]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement))) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const go = (q: string, replace: boolean) => {
    const next = new URLSearchParams(onSearch ? params : undefined);
    if (q.trim()) next.set("q", q);
    else next.delete("q");
    navigate(`/search?${next}`, { replace });
  };
  return (
    <form
      role="search"
      className="relative w-full max-w-xl"
      onSubmit={(e) => {
        e.preventDefault();
        clearTimeout(timer.current);
        go(value, onSearch);
      }}
    >
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted" />
      <input
        ref={inputRef}
        type="search"
        value={value}
        aria-label="Search files"
        placeholder="Search files and content…  (Ctrl K)"
        onChange={(e) => {
          const q = e.target.value;
          setValue(q);
          clearTimeout(timer.current);
          if (q.trim().length >= 2 || (onSearch && !q.trim())) timer.current = setTimeout(() => go(q, onSearch), 300);
        }}
        className="h-10 w-full rounded-xl border border-transparent bg-subtle pr-3 pl-9 text-sm placeholder:text-muted focus:border-accent focus:bg-panel focus:outline-none focus:ring-2 focus:ring-accent/25"
      />
    </form>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const config = useConfig();
  const invalidate = useInvalidateFiles();
  const [mobileOpen, setMobileOpen] = useState(false);
  const loc = useLocation();
  useEffect(() => setMobileOpen(false), [loc.pathname]);
  useEffect(() => {
    if (config.data) configureUploads({ maxSimpleUploadBytes: config.data.maxSimpleUploadBytes, maxUploadBytes: config.data.maxUploadBytes }, invalidate);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config.data]);
  return (
    <div className="flex h-full">
      <aside className="hidden w-60 shrink-0 border-r border-line bg-panel md:block">
        <Sidebar />
      </aside>
      {mobileOpen && (
        <div className="fixed inset-0 z-40 md:hidden">
          <div className="absolute inset-0 bg-black/40" onClick={() => setMobileOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-64 border-r border-line bg-panel shadow-pop">
            <button className="absolute top-3 right-3 rounded-lg p-1.5 hover:bg-hover" onClick={() => setMobileOpen(false)} aria-label="Close menu">
              <X className="size-4" />
            </button>
            <Sidebar onNavigate={() => setMobileOpen(false)} />
          </aside>
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line bg-panel px-3 sm:px-5">
          <button className="rounded-lg p-2 hover:bg-hover md:hidden" onClick={() => setMobileOpen(true)} aria-label="Open menu">
            <MenuIcon className="size-5" />
          </button>
          <GlobalSearch />
        </header>
        <main className="min-h-0 flex-1 overflow-y-auto"><Suspense fallback={<div className="flex justify-center p-10"><Spinner className="size-6" /></div>}>{children}</Suspense></main>
      </div>
      <UploadPanel />
    </div>
  );
}
