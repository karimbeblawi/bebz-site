// =============================================================
// api/add-playlist.js
//
// Receives playlist credentials from the website, encrypts
// username and password using AES-256-GCM with a server-side
// key, then stores in Supabase device_links.
//
// Environment variables required:
//   SUPABASE_URL
//   SUPABASE_SERVICE_KEY
//   PLAYLIST_ENCRYPTION_KEY  (32-byte hex string, 64 chars)
//
// Generate key: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
// =============================================================

import { createClient } from '@supabase/supabase-js';
import crypto from 'crypto';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const ALGORITHM = 'aes-256-gcm';

// Older builds ignore lock and removal time and can show the provider login.
// Arabic IPTV enforces them from 2.5.16. Bebz TV enforces them from 2.4.4.
function minPlaylistLockBuild(appId) {
  if (appId === 'arabic_iptv') return [2, 5, 16];
  return [2, 4, 4];
}

function parseAppBuild(value) {
  if (typeof value !== 'string') return null;
  const parts = value.trim().split('.');
  if (parts.length < 3) return null;
  const nums = [];
  for (let i = 0; i < 3; i++) {
    if (!/^\d+$/.test(parts[i])) return null;
    nums.push(Number(parts[i]));
  }
  return nums;
}

function buildSupportsPlaylistLock(value, appId) {
  const nums = parseAppBuild(value);
  const min = minPlaylistLockBuild(appId);
  if (!nums) return false;
  for (let i = 0; i < 3; i++) {
    if (nums[i] > min[i]) return true;
    if (nums[i] < min[i]) return false;
  }
  return true;
}

function encrypt(text) {
  if (!text) return '';
  const key = Buffer.from(process.env.PLAYLIST_ENCRYPTION_KEY, 'hex');
  const iv = crypto.randomBytes(12); // 96-bit IV for GCM
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Store as iv:tag:ciphertext (all hex)
  return iv.toString('hex') + ':' + tag.toString('hex') + ':' + encrypted.toString('hex');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { device_id, playlist_name, playlist_url, username, password, app_id, lock_password, delete_on } = req.body;

  if (!device_id || !playlist_url) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  if (!process.env.PLAYLIST_ENCRYPTION_KEY) {
    return res.status(500).json({ error: 'Encryption key not configured' });
  }

  const linksTable = (app_id === 'arabic_iptv') ? 'device_links_arabic' : 'device_links';

  // Playlist handoff is only for Device IDs the app already registered.
  // Inactive means support/deactivation — not "never paid"; those rows
  // still exist after first launch.
  const devicesTable = (app_id === 'arabic_iptv') ? 'devices_arabic' : 'devices';

  const { data: deviceRows, error: deviceError } = await supabase
    .from(devicesTable)
    .select('status')
    .eq('device_id', device_id)
    .limit(1);

  if (deviceError) {
    return res.status(500).json({ error: deviceError.message });
  }

  if (!deviceRows || deviceRows.length === 0) {
    return res.status(404).json({
      error: 'Activate this device first (free trial or subscription), then add a playlist.'
    });
  }

  const currentStatus = (deviceRows[0].status || '').toLowerCase();
  if (currentStatus === 'inactive') {
    return res.status(403).json({
      error: 'This device is inactive and cannot add a new playlist. Please contact support to reactivate it.'
    });
  }

  const expires = new Date();
  expires.setMinutes(expires.getMinutes() + 10);

  const isM3u = playlist_url.toLowerCase().endsWith('.m3u') || playlist_url.toLowerCase().endsWith('.m3u8');
  const resolvedName = playlist_name || (isM3u ? 'M3U Playlist' : 'My Playlist');

  const payload = {
    device_id,
    playlist_name: encrypt(resolvedName),
    playlist_url:  encrypt(playlist_url),
    username:      encrypt(username),
    password:      encrypt(password),
    consumed: false,
    expires_at: expires.toISOString(),
    ...(app_id ? { app_id } : {})
  };

  // expires_at stays the 10-minute handoff TTL.
  // lock_password is the TV lock. delete_on is the TV-local removal
  // moment YYYY-MM-DDTHH:MM. The server does not compare it to now,
  // because it does not know the TV's time zone.
  const lock = typeof lock_password === 'string' ? lock_password : '';
  if (lock.length > 64) {
    return res.status(400).json({ error: 'Playlist password must be 64 characters or less.' });
  }
  let deleteOn = '';
  if (delete_on) {
    const match = typeof delete_on === 'string'
      ? delete_on.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/)
      : null;
    const hh = match ? Number(match[2]) : 99;
    const mm = match ? Number(match[3]) : 99;
    const parsed = match ? new Date(`${match[1]}T${match[2]}:${match[3]}:00`) : new Date('');
    if (!match || hh > 23 || mm > 59 || Number.isNaN(parsed.getTime())) {
      return res.status(400).json({ error: 'Removal time must be YYYY-MM-DDTHH:MM.' });
    }
    deleteOn = `${match[1]}T${match[2]}:${match[3]}`;
  }
  if (lock || deleteOn) {
    const { data: buildRows, error: buildError } = await supabase
      .from(devicesTable)
      .select('build')
      .eq('device_id', device_id)
      .limit(1);
    if (buildError) {
      return res.status(500).json({ error: buildError.message });
    }
    const recorded = buildRows && buildRows[0] ? buildRows[0].build : '';
    if (!buildSupportsPlaylistLock(recorded, app_id)) {
      const shown = recorded
        ? `This TV last reported version ${recorded}.`
        : 'This TV has not reported a version yet.';
      const need = (app_id === 'arabic_iptv')
        ? 'Arabic IPTV 2.5.16 or newer'
        : 'Bebz TV 2.4.4 or newer';
      return res.status(409).json({
        error: shown + ' A playlist password or removal time requires ' + need + '. Open the updated app once on that TV, then try again.'
      });
    }
    payload.lock_password = lock ? encrypt(lock) : '';
    payload.delete_on = deleteOn;
  }

  const { data, error } = await supabase
    .from(linksTable)
    .insert([payload])
    .select('id');

  if (error) {
    const msg = error.message || 'Insert failed';
    if (/lock_password|delete_on/i.test(msg)) {
      const sqlFile = (app_id === 'arabic_iptv')
        ? 'sql/device_links_arabic_playlist_lock.sql'
        : 'sql/device_links_playlist_lock.sql';
      return res.status(500).json({
        error: 'Playlist lock columns are missing in Supabase. Run ' + sqlFile + ', then try again. ' + msg
      });
    }
    return res.status(500).json({ error: msg });
  }

  return res.status(200).json({ id: data[0].id });
}
