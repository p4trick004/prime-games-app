import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { api } from "./api";
import { useAuth } from "./auth";

export interface CustomerRow {
  id: string;
  auth_user_id: string | null;
  full_name: string;
  phone: string | null;
  email: string | null;
  customer_tier: "basic" | "standard" | "premium";
  credit_limit: number;
  customer_status: "active" | "suspended" | "blacklisted";
  phone_verified_at?: string | null;
  created_at: string;
}

export interface IdDefaults {
  id_type: string;
  id_number: string;
}

interface AuthMe {
  ok: boolean;
  customer: CustomerRow | null;
  link_pending: boolean;
  id_defaults?: IdDefaults | null;
  phone_verified?: boolean;
  identity_count?: number;
}

interface CustomerCtx {
  customer: CustomerRow | null;
  idDefaults: IdDefaults | null;
  linkPending: boolean;
  phoneVerified: boolean;
  identityCount: number;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

const Ctx = createContext<CustomerCtx | null>(null);

// Ensures the signed-in member has a customers row (register_customer is
// idempotent) and exposes tier/credit/link state from the backend, never
// from browser assumptions.
export function CustomerProvider({ children }: { children: ReactNode }) {
  const { session, accessToken } = useAuth();
  const [customer, setCustomer] = useState<CustomerRow | null>(null);
  const [idDefaults, setIdDefaults] = useState<IdDefaults | null>(null);
  const [linkPending, setLinkPending] = useState(false);
  const [phoneVerified, setPhoneVerified] = useState(false);
  const [identityCount, setIdentityCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!session) {
      setCustomer(null);
      setIdDefaults(null);
      setLinkPending(false);
      setPhoneVerified(false);
      setIdentityCount(0);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const token = await accessToken();
      let me = await api<AuthMe>("auth_me", { token });
      if (!me.customer && !me.link_pending) {
        const reg = await api<{ customer: CustomerRow | null; link_pending: boolean }>("register_customer", { method: "POST", token });
        if (reg.customer) me = { ok: true, customer: reg.customer, link_pending: false };
        else me = { ok: true, customer: null, link_pending: reg.link_pending };
      }
      setCustomer(me.customer);
      setIdDefaults(me.id_defaults ?? null);
      setLinkPending(me.link_pending);
      setPhoneVerified(Boolean(me.phone_verified));
      setIdentityCount(me.identity_count ?? (me.customer ? 1 : 0));
    } catch (e) {
      setError(e instanceof Error ? e.message : "request_failed");
    } finally {
      setLoading(false);
    }
  }, [session, accessToken]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo(() => ({ customer, idDefaults, linkPending, phoneVerified, identityCount, loading, error, refresh }), [customer, idDefaults, linkPending, phoneVerified, identityCount, loading, error, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useCustomer(): CustomerCtx {
  const v = useContext(Ctx);
  if (!v) throw new Error("useCustomer outside provider");
  return v;
}