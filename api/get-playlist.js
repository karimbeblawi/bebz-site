// =============================================================
// api/get-playlist.js
//
// Called by the Roku app to fetch and decrypt playlist
// credentials for a device. Decrypts username/password
// server-side so the encryption key never leaves the server.
//
// GET /api/get-playlist?device_id=XXXX
//
// Returns: { found: false } or { found: true, link: {...} }
// with decrypted username and password.
// =============================================================
import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);
const ALGORITHM = 'aes-256-gcm';
 
// An encrypted value is always exactly three colon-separated hex
// segments: iv:tag:data. Checking for "contains a colon" alone is
// not enough -- URLs almost always contain a colon too (http://,
// or a port like :8080), which misidentifies legacy plaintext
// URLs as ciphertext and silently corrupts them to ''.
function isLikelyEncrypted(value) {
  const parts = value.split(':');
  if (parts.length !== 3) return false;
  const hexPattern = /^[0-9a-f]+$/i;
  return parts.every((p) => p.length > 0 && hexPattern.test(p));
}
 
function decrypt(encrypted) {
  if (!encrypted) return '';
  // Support legacy plain-text values (before encryption was added)
  if (!isLikelyEncrypted(encrypted)) return encrypted;
  try {
    const key = Buffer.from(process.env.PLAYLIST_ENCRYPTION_KEY, 'hex');
    const [ivHex, tagHex, dataHex] = encrypted.split(':');
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const data = Buffer.from(dataHex, 'hex');
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(tag);
    return decipher.update(data, undefined, 'utf8') + decipher.final('utf8');
  } catch (e) {
    console.error('Decrypt error:', e.message);
    return '';
  }
}
export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const { device_id, app_id, roku_client_id, build, app_language } = req.query;
  if (!device_id) {
    return res.status(400).json({ error: 'Missing device_id' });
  }
  const presencePayload = {
    device_id: String(device_id).trim().toUpperCase(),
    app_id: app_id === 'arabic_iptv' ? 'arabic_iptv' : 'bebztv',
    seen_at: new Date().toISOString()
  };
  if (roku_client_id) presencePayload.roku_client_id = String(roku_client_id);
  if (build) presencePayload.build = String(build);
  if (app_language) presencePayload.app_language = String(app_language);
  const presenceResult = await supabase
    .from('device_presence')
    .upsert(presencePayload, { onConflict: 'device_id,app_id' });
  if (presenceResult.error) {
    console.error('device_presence upsert:', presenceResult.error.message);
  }
  const linksTable = (app_id === 'arabic_iptv') ? 'device_links_arabic' : 'device_links';
  const arabic = app_id === 'arabic_iptv';
  const baseCols = 'id, device_id, playlist_name, playlist_url, username, password';
  const cols = arabic ? baseCols + ', lock_password, delete_on' : baseCols;
  let { data, error } = await supabase
    .from(linksTable)
    .select(cols)
    .eq('device_id', device_id)
    .eq('consumed', false)
    .order('id', { ascending: false })
    .limit(1);
  if (error && arabic) {
    const retry = await supabase
      .from(linksTable)
      .select(baseCols)
      .eq('device_id', device_id)
      .eq('consumed', false)
      .order('id', { ascending: false })
      .limit(1);
    if (!retry.error) {
      console.error('get-playlist lock columns missing:', error.message);
      data = retry.data;
      error = null;
    }
  }
  if (error) {
    return res.status(500).json({ error: error.message });
  }
  if (!data || data.length === 0) {
    return res.status(200).json({ found: false });
  }
  const link = data[0];
  // Decrypt all fields server-side
  link.playlist_name = decrypt(link.playlist_name);
  link.playlist_url  = decrypt(link.playlist_url);
  link.username      = decrypt(link.username);
  link.password      = decrypt(link.password);
  if (arabic && Object.prototype.hasOwnProperty.call(link, 'lock_password')) {
    link.lock_password = decrypt(link.lock_password);
    link.delete_on = link.delete_on || '';
  }
  return res.status(200).json({ found: true, link });
}
