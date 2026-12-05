-- 2026-12-06
-- Security fix (F1): public.link_customer_auth() is SECURITY DEFINER and was
-- executable by PUBLIC (anon + authenticated) through PostgREST. Any caller
-- could attach an auth user to an existing guest customer without the OTP or
-- admin verification this function exists to enforce.
--
-- Legitimate callers use the Edge Function's service_role client only:
--   * admin_assisted -> admin_link_approve (HMAC-authorized)
--   * otp            -> verified phone-verification claim/resolution
-- Revoke the default PUBLIC grant and the explicit anon/authenticated grants.

revoke execute on function public.link_customer_auth(uuid, uuid, text, text)
  from public, anon, authenticated;

grant execute on function public.link_customer_auth(uuid, uuid, text, text)
  to service_role;
