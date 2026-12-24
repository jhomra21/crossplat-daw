import { ConvexClient } from "convex/browser";
import { hashKey, useQuery, useQueryClient } from "@tanstack/solid-query";
import { createEffect, createMemo, createSignal, untrack } from "solid-js";
import { z } from "zod";

import { api } from "../../convex/_generated/api";
import type {
  FunctionReference,
  FunctionArgs,
  FunctionReturnType,
} from "convex/server";
import { withSettledData, type SettledQueryResult } from "~/lib/settled-query";

const convexUrl = z.string().min(1).parse(import.meta.env.VITE_CONVEX_URL);
let convexAuthConfigured = false;

// A failed sign-in would otherwise leave the client unauthenticated until a reload: the next cloud request signs in again (query() goes through onUpdate()).
class RecoveringConvexClient extends ConvexClient {
  override onUpdate: ConvexClient['onUpdate'] = (query, args, callback, onError) => {
    signInAgain();

    return super.onUpdate(query, args, callback, onError);
  };

  override mutation: ConvexClient['mutation'] = (mutation, args, options) => {
    signInAgain();

    return super.mutation(mutation, args, options);
  };

  override action: ConvexClient['action'] = (action, args) => {
    signInAgain();

    return super.action(action, args);
  };
}

const convex = new RecoveringConvexClient(convexUrl);
const convexAccessTokenSchema = z.object({ token: z.string() });

// Why no token was issued, in words a dialog can show.
const readConvexAccessToken = async (): Promise<{ token: string } | { problem: string }> => {
  let response: Response;

  try {
    response = await fetch('/api/convex-auth/token', { credentials: 'include' });
  } catch {
    return { problem: 'Could not reach the server to sign in to the cloud. Check your connection and try again.' };
  }

  if (response.status === 401) return { problem: 'Your session has expired. Sign in again to use the cloud.' };

  if (!response.ok) return { problem: 'Cloud sign-in is not available right now: the server could not issue a cloud token.' };

  const body = convexAccessTokenSchema.safeParse(await response.json());

  return body.success ? { token: body.data.token } : { problem: 'Cloud sign-in is not available right now: the server answered without a cloud token.' };
};

// A fetcher that throws leaves the client's socket paused for good, so every mutation queues and never settles. Null reports a failed sign-in instead.
const fetchConvexAccessToken = async () => {
  const result = await readConvexAccessToken();

  return 'token' in result ? result.token : null;
};

let convexAuthFailed = false;

const signInToConvex = () => convex.setAuth(fetchConvexAccessToken, (authenticated) => { convexAuthFailed = !authenticated; });

const configureConvexAuth = () => {
  if (convexAuthConfigured) return;
  convexAuthConfigured = true;
  signInToConvex();
};

const signInAgain = () => {
  if (!convexAuthFailed) return;
  convexAuthFailed = false;
  signInToConvex();
};

/** Throws the reason a cloud action cannot run when no Convex token can be issued, instead of letting it queue behind the unauthenticated client. */
export const requireConvexSignIn = async () => {
  const result = await readConvexAccessToken();

  if ('problem' in result) throw new Error(result.problem);
  signInAgain();
};

type BrowserWindow = Window & {
  readonly document: Document
  readonly addEventListener: Window['addEventListener']
}

const hasBrowserWindowCapabilities = (
  value: Window | undefined,
): value is BrowserWindow => (
  value !== undefined
  && 'addEventListener' in value
  && 'document' in value
)

if (hasBrowserWindowCapabilities(globalThis.window)) {
  configureConvexAuth();
  globalThis.window.addEventListener('online', signInAgain);
}

export type ConvexQueryResult<TData> = Pick<SettledQueryResult<TData, Error>, 'data' | 'status' | 'error' | 'isPending' | 'isLoading'> & {
  refetch: () => Promise<void>
}

// Module scope on purpose: query-core keeps a query's options for gcTime after its observer goes, and a function written
// inside the hook would keep its caller (a closed editor) alive with them.
const convexQueryFn = <Query extends FunctionReference<"query">>(
  query: Query,
  currentArgs: FunctionArgs<Query> | null | undefined,
) => async () => {
  if (currentArgs === null || currentArgs === undefined) {
    throw new Error('Query args are null or undefined');
  }

  return await convex.query(query, currentArgs);
};

// Type-safe Convex query hook using TanStack Query with real-time subscriptions
export function useConvexQuery<
  Query extends FunctionReference<"query">,
>(
  query: Query,
  args: () => FunctionArgs<Query> | null | undefined,
  queryKey: () => (string | number | boolean | null | undefined)[],
): ConvexQueryResult<FunctionReturnType<Query>> {
  const queryClient = useQueryClient();

  const hasArgs = createMemo(() => {
    const currentArgs = args();

    return currentArgs !== null && currentArgs !== undefined;
  });

  // A disabled Query 6 query with nothing cached hands Solid one promise that never settles, which keeps every disposed
  // reader alive (TanStack/query#12886), so the query exists only while there is something to ask for or already cached.
  const [cacheFills, setCacheFills] = createSignal(0);

  const hasQuery = createMemo(() => {
    cacheFills();

    return hasArgs() || queryClient.getQueryData(['convex', ...queryKey()]) !== undefined;
  });

  // getQueryData is not reactive, so while there is no query to observe the key, watch the cache for another reader's data.
  createEffect(
    () => hasQuery() ? undefined : hashKey(['convex', ...queryKey()]),
    (hash) => {
      if (hash === undefined) return;

      const check = () => {
        if (queryClient.getQueryCache().get(hash)?.state.data !== undefined) setCacheFills((fills) => fills + 1);
      };

      const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.query.queryHash === hash) check();
      });

      check();

      return unsubscribe;
    },
  );

  const activeQuery = createMemo(() => hasQuery()
    ? untrack(() => withSettledData(useQuery(() => ({
      queryKey: ['convex', ...queryKey()],
      queryFn: convexQueryFn(query, args()),
      enabled: hasArgs(),
      staleTime: 1000 * 60 * 5, // 5 minutes - we rely on real-time invalidation
      refetchOnWindowFocus: false, // Rely on real-time updates instead
      refetchOnReconnect: true, // Refetch when connection is restored
    }))))
    : undefined);

  // Set up Convex real-time subscription to invalidate TanStack Query cache
  createEffect(
    () => args(),
    (currentArgs) => {
      if (currentArgs === null || currentArgs === undefined) {
        return;
      }

      let unsubscribe: (() => void) | undefined;

      try {
        unsubscribe = convex.onUpdate(
          query,
          currentArgs,
          (newData) => {
            // Update TanStack Query cache with new data from Convex
            // Wrap in untrack to avoid Solid tracking these writes and re-running this effect
            untrack(() => {
              queryClient.setQueryData(['convex', ...queryKey()], newData);
            });
          },
          (error: Error) => {
            // Handle subscription errors by invalidating the query
            console.warn('Convex subscription error:', error);
            untrack(() => {
              queryClient.invalidateQueries({ queryKey: ['convex', ...queryKey()] });
            });
          }
        );
      } catch (error) {
        console.warn('Failed to set up Convex subscription:', error);
      }

      return () => {
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch (error) {
            console.warn('Failed to cleanup Convex subscription:', error);
          }
        }
      };
    },
  );

  return {
    get data() {
      return activeQuery()?.data;
    },
    get status() {
      return activeQuery()?.status ?? 'pending';
    },
    get error() {
      return activeQuery()?.error ?? null;
    },
    get isPending() {
      return activeQuery()?.isPending ?? true;
    },
    get isLoading() {
      return activeQuery()?.isLoading ?? false;
    },
    refetch: async () => {
      await activeQuery()?.refetch();
    },
  };
}

export const convexClient = convex;
export const convexApi = api;
