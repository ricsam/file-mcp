import { QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Me, PublicConfig, SpaceSummary } from "../../shared/types";
import { api, ApiError } from "./api";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      retry: (count, err) => !(err instanceof ApiError && err.status < 500) && count < 2,
    },
  },
});

export type AppConfig = PublicConfig;

export function useConfig() {
  return useQuery({ queryKey: ["config"], queryFn: () => api.get<AppConfig>("/api/config", { noAuthRedirect: true }), staleTime: 60_000 });
}

/** The signed-in user, or null when signed out (never redirects). */
export function useMeOptional() {
  return useQuery({
    queryKey: ["me"],
    queryFn: async () => {
      try {
        return await api.get<Me>("/api/me", { noAuthRedirect: true });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 60_000,
  });
}

/** Use inside the signed-in shell, where me is guaranteed loaded. */
export function useMe(): Me {
  const { data } = useMeOptional();
  if (!data) throw new Error("useMe outside of signed-in shell");
  return data;
}

export function useSpaces() {
  return useQuery({ queryKey: ["spaces"], queryFn: () => api.get<{ spaces: SpaceSummary[] }>("/api/spaces").then((r) => r.spaces) });
}

export function useInvalidateFiles() {
  const qc = useQueryClient();
  return () => {
    for (const key of ["children", "node", "recent", "trash", "shared", "search", "spaces", "versions", "shares", "public"]) qc.invalidateQueries({ queryKey: [key] });
  };
}
