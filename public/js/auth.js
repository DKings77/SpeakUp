// =====================================================================
// Cliente Supabase + login (un único usuario, email + contraseña)
// =====================================================================
import { createClient } from "./vendor/supabase.js";
import { SUPABASE_URL, SUPABASE_ANON_KEY } from "./config.js";

// ¿Venimos del enlace del email "restablecer contraseña"? (hay que mirarlo antes de que Supabase limpie la URL)
export const cameFromRecovery = /type=recovery/.test(location.hash);

export const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true },
});

export async function currentSession() {
  const { data } = await sb.auth.getSession();
  return data.session;
}

export async function login(email, password) {
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error("Email o contraseña incorrectos");
}

/** Envía el email para poner una contraseña nueva. El enlace vuelve a esta misma página. */
export async function sendPasswordReset(email) {
  const redirectTo = location.origin + location.pathname;
  const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo });
  if (error) throw new Error("No se pudo enviar el email: " + error.message);
}

export async function updatePassword(password) {
  if (!password || password.length < 8) throw new Error("La contraseña debe tener al menos 8 caracteres");
  const { error } = await sb.auth.updateUser({ password });
  if (error) throw new Error("No se pudo cambiar: " + error.message);
}

export async function logout() {
  await sb.auth.signOut();
}
