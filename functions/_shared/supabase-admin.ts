import { createClient, SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { supabaseSecretKey } from './supabase-keys.ts';

let adminClient: SupabaseClient | null = null;

/**
 * Get a Supabase client with the project's secret key, or its service_role key where that is all there is.
 * This client bypasses RLS and should only be used for server-side operations.
 */
export function getAdminClient(): SupabaseClient {
  if (adminClient) return adminClient;

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;

  // Without a key `createClient` throws, which is what an install without one has always got.
  adminClient = createClient(supabaseUrl, supabaseSecretKey()?.value ?? '', {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });

  return adminClient;
}
