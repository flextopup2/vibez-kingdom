import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import agoraToken from 'agora-token';

const { RtcTokenBuilder, RtcRole } = agoraToken;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const indexPath = path.join(__dirname, 'index.html');
const agoraBundlePath = path.join(
  __dirname,
  'node_modules',
  'agora-rtc-sdk-ng',
  'AgoraRTC_N-production.min.js'
);

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://pkdevbxjhimryluhahhz.supabase.co').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_syFjRwzmX5_v2fun9rUEjA_zwXdt-Ek';

const CHANNEL_RE = /^[a-zA-Z0-9_-]{3,48}$/;
const TOKEN_TTL_SECONDS = 3600;
const ROOM_STALE_MS = 6 * 60 * 60 * 1000;

/** Active live streams keyed by channel name (in-memory registry) */
const liveRooms = new Map();

app.use(express.json({ limit: '64kb' }));

function getAgoraConfig() {
  const appId = (process.env.AGORA_APP_ID || '').trim();
  const appCertificate = (process.env.AGORA_APP_CERTIFICATE || '').trim();
  return { appId, appCertificate, configured: appId.length > 0 };
}

function makeHostChannel(userId) {
  const compact = String(userId || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 20);
  return `vk_live_${compact}`;
}

function pruneStaleRooms() {
  const now = Date.now();
  for (const [channel, room] of liveRooms.entries()) {
    if (now - room.lastActiveAt > ROOM_STALE_MS) {
      liveRooms.delete(channel);
    }
  }
}

async function requireAuth(req, res, next) {
  const authHeader = String(req.headers.authorization || '');
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }
  const accessToken = match[1].trim();
  if (!accessToken) {
    return res.status(401).json({ error: 'Invalid session token.' });
  }
  try {
    const resp = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        apikey: SUPABASE_ANON_KEY,
      },
    });
    if (!resp.ok) {
      return res.status(401).json({ error: 'Session expired. Please sign in again.' });
    }
    const user = await resp.json();
    if (!user || !user.id) {
      return res.status(401).json({ error: 'Unable to verify user.' });
    }
    req.user = user;
    req.accessToken = accessToken;
    next();
  } catch {
    return res.status(502).json({ error: 'Could not verify session right now.' });
  }
}

/* Serve bundled Agora Web SDK locally (no external CDN dependency) */
app.get('/vendor/agora-rtc.js', (_req, res) => {
  res.type('application/javascript');
  res.sendFile(agoraBundlePath);
});

/* Public status check (never exposes credentials) */
app.get('/api/agora/status', (_req, res) => {
  const { configured, appCertificate } = getAgoraConfig();
  res.json({
    configured,
    tokenAuthEnabled: Boolean(configured && appCertificate),
  });
});

/* List active live broadcast rooms */
app.get('/api/live/rooms', (_req, res) => {
  pruneStaleRooms();
  const rooms = [...liveRooms.values()].sort((a, b) => b.startedAt - a.startedAt);
  res.json({ rooms });
});

/* Generate server-signed Agora RTC token */
app.post('/api/agora/token', requireAuth, (req, res) => {
  const { appId, appCertificate, configured } = getAgoraConfig();
  if (!configured) {
    return res.status(503).json({
      configured: false,
      error: 'Live streaming is temporarily unavailable.',
    });
  }

  const rawRole = String(req.body?.role || 'audience').toLowerCase();
  if (rawRole !== 'host' && rawRole !== 'audience') {
    return res.status(400).json({ error: 'Invalid role. Must be host or audience.' });
  }

  const hostChannel = makeHostChannel(req.user.id);
  const requestedChannel = String(req.body?.channel || '').trim();
  const channel = rawRole === 'host' ? hostChannel : requestedChannel;

  if (!CHANNEL_RE.test(channel)) {
    return res.status(400).json({ error: 'Invalid live channel name.' });
  }

  // Random positive 32-bit integer UID for Agora RTC
  const uid = Math.floor(100000 + Math.random() * 899999999);
  const rtcRole = rawRole === 'host' ? RtcRole.PUBLISHER : RtcRole.SUBSCRIBER;

  let token = null;
  if (appCertificate) {
    try {
      token = RtcTokenBuilder.buildTokenWithUid(
        appId,
        appCertificate,
        channel,
        uid,
        rtcRole,
        TOKEN_TTL_SECONDS,
        TOKEN_TTL_SECONDS
      );
    } catch {
      return res.status(500).json({ error: 'Failed to generate live stream token.' });
    }
  }

  res.json({
    configured: true,
    appId,
    token,
    channel,
    uid,
    role: rawRole,
    expiresIn: TOKEN_TTL_SECONDS,
  });
});

/* Register authenticated host's live room */
app.post('/api/live/start', requireAuth, (req, res) => {
  pruneStaleRooms();
  const channel = makeHostChannel(req.user.id);
  const rawUsername = String(req.body?.username || req.user.user_metadata?.username || 'creator')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .slice(0, 24) || 'creator';
  const title = String(req.body?.title || '').trim().slice(0, 80) || 'Live on Vibez Kingdom';
  const rawStreamType = String(req.body?.streamType || 'video').trim().toLowerCase();
  const streamType = rawStreamType === 'audio' ? 'audio' : 'video';
  const now = Date.now();

  const room = {
    channel,
    hostId: req.user.id,
    hostUsername: rawUsername,
    title,
    streamType,
    startedAt: now,
    lastActiveAt: now,
    viewerCount: 1,
  };
  liveRooms.set(channel, room);
  res.json({ room });
});

/* Stop only the authenticated host's own live room */
app.post('/api/live/stop', requireAuth, (req, res) => {
  const channel = makeHostChannel(req.user.id);
  const existing = liveRooms.get(channel);
  if (existing && existing.hostId === req.user.id) {
    liveRooms.delete(channel);
  }
  res.json({ ok: true });
});

/* Update live room viewer count / keep-alive heartbeat */
app.post('/api/live/heartbeat', requireAuth, (req, res) => {
  const channel = String(req.body?.channel || '').trim();
  if (!CHANNEL_RE.test(channel)) {
    return res.status(400).json({ error: 'Invalid channel name.' });
  }
  const room = liveRooms.get(channel);
  if (!room) {
    return res.status(404).json({ error: 'Live session ended.' });
  }
  room.lastActiveAt = Date.now();
  const delta = Number(req.body?.viewerDelta);
  if (Number.isFinite(delta) && (delta === 1 || delta === -1)) {
    room.viewerCount = Math.max(1, room.viewerCount + delta);
  }
  res.json({ room });
});

/* ================= MUSIC SYSTEM (VIBEZKINGDOM STUDIO ONLY) ================= */
/* All commercial/external music APIs removed. Sounds come exclusively from approved
   VibezKingdom Studio uploads (public.songs) and user video Original Sounds. */

/* ================= ADMIN VERIFICATION PANEL (STRICT SERVER-SIDE RBAC) ================= */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sbHeaders(accessToken, extra = {}) {
  return {
    apikey: SUPABASE_ANON_KEY,
    Authorization: `Bearer ${accessToken}`,
    ...extra,
  };
}

async function sbJson(pathWithQuery, accessToken, options = {}) {
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/${pathWithQuery}`, {
    method: options.method || 'GET',
    headers: sbHeaders(accessToken, options.headers || {}),
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  let data = null;
  const text = await resp.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }
  return { ok: resp.ok, status: resp.status, data, headers: resp.headers };
}

async function getExactCount(table, filterQuery, accessToken) {
  const resp = await fetch(`${SUPABASE_URL}/rest/v1/${table}?${filterQuery}&select=id`, {
    method: 'HEAD',
    headers: sbHeaders(accessToken, { Prefer: 'count=exact' }),
  });
  if (!resp.ok) return 0;
  const range = resp.headers.get('content-range') || '';
  const m = range.match(/\/(\d+)$/);
  return m ? Number(m[1]) : 0;
}

/* Server-side admin check using caller's verified JWT + publishable key (never service role key) */
async function requireAdmin(req, res, next) {
  try {
    const out = await sbJson(
      `profiles?id=eq.${encodeURIComponent(req.user.id)}&select=id,username,is_admin&limit=1`,
      req.accessToken
    );
    if (!out.ok || !Array.isArray(out.data) || !out.data.length) {
      return res.status(403).json({ error: 'Admin access denied.' });
    }
    const profile = out.data[0];
    if (profile.is_admin !== true) {
      return res.status(403).json({ error: 'Admin access required.' });
    }
    req.adminProfile = profile;
    next();
  } catch {
    return res.status(502).json({ error: 'Could not verify admin permissions.' });
  }
}

/* Confirm admin privileges from the server */
app.get('/api/admin/me', requireAuth, requireAdmin, (req, res) => {
  res.json({
    isAdmin: true,
    id: req.adminProfile.id,
    username: req.adminProfile.username,
  });
});

/* 1. Search users by username + 2. Return profile, followers, posts count, is_verified status */
app.get('/api/admin/search', requireAuth, requireAdmin, async (req, res) => {
  const raw = String(req.query.q || '').trim().replace(/^@+/, '').slice(0, 40);
  const safe = raw.replace(/[^a-zA-Z0-9_.-]/g, '');
  if (!safe) {
    return res.status(400).json({ error: 'Enter a username to search.' });
  }
  try {
    let schemaReady = true;
    let out = await sbJson(
      `profiles?username=ilike.*${encodeURIComponent(safe)}*&select=id,username,bio,avatar_url,coins,is_admin,is_verified,verification_type,created_at&limit=15`,
      req.accessToken
    );
    // Gracefully fall back if is_verified / verification_type columns are not migrated yet
    if (!out.ok && out.data && (out.data.code === '42703' || String(out.data.message || '').includes('is_verified'))) {
      schemaReady = false;
      out = await sbJson(
        `profiles?username=ilike.*${encodeURIComponent(safe)}*&select=id,username,bio,avatar_url,coins,is_admin,created_at&limit=15`,
        req.accessToken
      );
    }
    if (!out.ok) {
      return res.status(502).json({ error: out.data?.message || 'Could not search users.' });
    }
    const rows = Array.isArray(out.data) ? out.data : [];
    const enriched = await Promise.all(
      rows.map(async (u) => {
        const [followersCount, postsCount] = await Promise.all([
          getExactCount('follows', `following_id=eq.${encodeURIComponent(u.id)}`, req.accessToken),
          getExactCount('posts', `user_id=eq.${encodeURIComponent(u.id)}`, req.accessToken),
        ]);
        return {
          id: u.id,
          username: u.username,
          bio: u.bio || '',
          avatar_url: u.avatar_url || null,
          coins: Number(u.coins) || 0,
          is_admin: u.is_admin === true,
          is_verified: u.is_verified === true,
          verification_type: u.verification_type || null,
          created_at: u.created_at || null,
          followers_count: followersCount,
          posts_count: postsCount,
        };
      })
    );
    res.json({ users: enriched, schemaReady });
  } catch {
    res.status(502).json({ error: 'User search failed. Please try again.' });
  }
});

/* 3 & 4. Give or Remove Gold Verification Badge (strictly never modifies is_admin) */
app.post('/api/admin/badge', requireAuth, requireAdmin, async (req, res) => {
  const userId = String(req.body?.userId || '').trim();
  const grant = req.body?.grant;
  if (!UUID_RE.test(userId)) {
    return res.status(400).json({ error: 'Invalid user ID.' });
  }
  if (typeof grant !== 'boolean') {
    return res.status(400).json({ error: 'Invalid badge action.' });
  }
  const updateBody = grant
    ? { is_verified: true, verification_type: 'gold' }
    : { is_verified: false, verification_type: null };
  try {
    const out = await sbJson(
      `profiles?id=eq.${encodeURIComponent(userId)}`,
      req.accessToken,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: updateBody,
      }
    );
    if (!out.ok) {
      if (out.data?.code === '42703' || String(out.data?.message || '').includes('is_verified')) {
        return res.status(503).json({
          schemaMissing: true,
          error: 'Verification columns (is_verified, verification_type) are not added to profiles yet. Run the SQL setup in Supabase first.',
        });
      }
      if (out.status === 401 || out.status === 403) {
        return res.status(403).json({
          error: 'Supabase RLS blocked this update. Apply the admin RLS policy in Supabase SQL Editor.',
        });
      }
      return res.status(502).json({ error: out.data?.message || 'Could not update badge.' });
    }
    const updated = Array.isArray(out.data) ? out.data[0] : null;
    if (!updated) {
      return res.status(403).json({
        error: 'Update affected 0 rows. Confirm admin RLS policy is enabled for public.profiles.',
      });
    }
    res.json({
      ok: true,
      user: {
        id: updated.id,
        username: updated.username,
        is_verified: updated.is_verified === true,
        verification_type: updated.verification_type || null,
      },
    });
  } catch {
    res.status(502).json({ error: 'Could not update verification badge right now.' });
  }
});

/* 5. List verification applications */
app.get('/api/admin/applications', requireAuth, requireAdmin, async (req, res) => {
  try {
    const out = await sbJson(
      'verification_applications?select=*&order=created_at.desc&limit=50',
      req.accessToken
    );
    if (!out.ok) {
      if (out.status === 404 || out.data?.code === 'PGRST205') {
        return res.json({ applications: [], tableReady: false });
      }
      return res.status(502).json({ error: out.data?.message || 'Could not load applications.' });
    }
    const apps = Array.isArray(out.data) ? out.data : [];
    const enriched = await Promise.all(
      apps.map(async (appRow) => {
        let profile = null;
        if (appRow.user_id && UUID_RE.test(String(appRow.user_id))) {
          const pOut = await sbJson(
            `profiles?id=eq.${encodeURIComponent(appRow.user_id)}&select=id,username,is_verified,verification_type&limit=1`,
            req.accessToken
          );
          if (pOut.ok && Array.isArray(pOut.data) && pOut.data.length) profile = pOut.data[0];
        }
        return {
          id: appRow.id,
          user_id: appRow.user_id,
          username: appRow.username || profile?.username || 'user',
          reason: appRow.reason || appRow.note || '',
          status: appRow.status || 'pending',
          created_at: appRow.created_at || null,
          is_verified: profile?.is_verified === true,
          verification_type: profile?.verification_type || null,
        };
      })
    );
    res.json({ applications: enriched, tableReady: true });
  } catch {
    res.status(502).json({ error: 'Could not load verification applications.' });
  }
});

/* 5b. Approve or Reject a verification application */
app.post('/api/admin/applications/review', requireAuth, requireAdmin, async (req, res) => {
  const applicationId = String(req.body?.applicationId || '').trim();
  const action = String(req.body?.action || '').trim().toLowerCase();
  if (!UUID_RE.test(applicationId)) {
    return res.status(400).json({ error: 'Invalid application ID.' });
  }
  if (action !== 'approve' && action !== 'reject') {
    return res.status(400).json({ error: 'Action must be approve or reject.' });
  }
  try {
    const appLookup = await sbJson(
      `verification_applications?id=eq.${encodeURIComponent(applicationId)}&select=id,user_id,status&limit=1`,
      req.accessToken
    );
    if (!appLookup.ok) {
      return res.status(appLookup.status === 404 ? 503 : 502).json({
        error: appLookup.data?.message || 'Verification applications table is not ready yet.',
      });
    }
    const appRow = Array.isArray(appLookup.data) ? appLookup.data[0] : null;
    if (!appRow) {
      return res.status(404).json({ error: 'Application not found.' });
    }

    if (action === 'approve') {
      const pPatch = await sbJson(
        `profiles?id=eq.${encodeURIComponent(appRow.user_id)}`,
        req.accessToken,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: { is_verified: true, verification_type: 'gold' },
        }
      );
      if (!pPatch.ok || !Array.isArray(pPatch.data) || !pPatch.data.length) {
        return res.status(pPatch.status === 403 ? 403 : 502).json({
          error: pPatch.data?.message || 'Could not grant Gold Badge. Verify profile columns and admin RLS policy.',
        });
      }
    }

    const nextStatus = action === 'approve' ? 'approved' : 'rejected';
    const aPatch = await sbJson(
      `verification_applications?id=eq.${encodeURIComponent(applicationId)}`,
      req.accessToken,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: {
          status: nextStatus,
          reviewed_at: new Date().toISOString(),
          reviewed_by: req.user.id,
        },
      }
    );
    if (!aPatch.ok) {
      return res.status(aPatch.status === 403 ? 403 : 502).json({
        error: aPatch.data?.message || 'Could not update application status.',
      });
    }

    res.json({ ok: true, applicationId, status: nextStatus, userId: appRow.user_id });
  } catch {
    res.status(502).json({ error: 'Could not review application right now.' });
  }
});

/* ================= ADMIN STUDIO SONGS REVIEW (SERVER-SIDE RBAC) ================= */
const ALLOWED_SONG_FILTERS = new Set(['pending', 'approved', 'rejected', 'reported', 'all']);

app.get('/api/admin/songs', requireAuth, requireAdmin, async (req, res) => {
  const filter = String(req.query.status || 'pending').trim().toLowerCase();
  const safeFilter = ALLOWED_SONG_FILTERS.has(filter) ? filter : 'pending';
  try {
    let query = 'songs?select=*&order=created_at.desc&limit=100';
    if (safeFilter === 'pending' || safeFilter === 'approved' || safeFilter === 'rejected') {
      query = `songs?status=eq.${encodeURIComponent(safeFilter)}&select=*&order=created_at.desc&limit=100`;
    }
    const out = await sbJson(query, req.accessToken);
    if (!out.ok) {
      if (out.status === 404 || out.data?.code === 'PGRST205') {
        return res.json({ songs: [], tableReady: false });
      }
      if (out.data?.code === '42501') {
        return res.json({
          songs: [],
          tableReady: false,
          permissionMissing: true,
          error: 'Database permissions missing for songs table. Run the GRANT statements in Supabase SQL Editor.',
        });
      }
      return res.status(502).json({ error: out.data?.message || 'Could not load Studio songs.' });
    }
    const rows = Array.isArray(out.data) ? out.data : [];

    // Best-effort report counts from sound_reports table
    const reportCounts = new Map();
    const reportReasons = new Map();
    try {
      const rOut = await sbJson('sound_reports?select=song_id,reason&order=created_at.desc&limit=300', req.accessToken);
      if (rOut.ok && Array.isArray(rOut.data)) {
        for (const r of rOut.data) {
          if (!r || !r.song_id) continue;
          reportCounts.set(r.song_id, (reportCounts.get(r.song_id) || 0) + 1);
          if (!reportReasons.has(r.song_id) && r.reason) {
            reportReasons.set(r.song_id, String(r.reason).slice(0, 140));
          }
        }
      }
    } catch {
      // Ignore if sound_reports table is not yet created
    }

    // Enrich with owner profile username & verification status
    const ownerIds = [...new Set(rows.map((s) => s.owner_id).filter((id) => UUID_RE.test(String(id || ''))))];
    const ownerMap = new Map();
    await Promise.all(
      ownerIds.slice(0, 50).map(async (uid) => {
        let pOut = await sbJson(
          `profiles?id=eq.${encodeURIComponent(uid)}&select=id,username,is_verified&limit=1`,
          req.accessToken
        );
        if (!pOut.ok && pOut.data?.code === '42703') {
          pOut = await sbJson(
            `profiles?id=eq.${encodeURIComponent(uid)}&select=id,username&limit=1`,
            req.accessToken
          );
        }
        if (pOut.ok && Array.isArray(pOut.data) && pOut.data[0]) {
          ownerMap.set(uid, pOut.data[0]);
        }
      })
    );

    let enriched = rows.map((s) => {
      const owner = ownerMap.get(s.owner_id) || {};
      return {
        id: s.id,
        owner_id: s.owner_id,
        owner_username: owner.username || 'creator',
        owner_verified: owner.is_verified === true,
        title: s.title,
        artist_name: s.artist_name,
        genre: s.genre,
        audio_url: s.audio_url,
        cover_url: s.cover_url || null,
        lyrics: s.lyrics || '',
        license_type: s.license_type || 'artist_free',
        rights_confirmed: s.rights_confirmed === true,
        status: s.status || 'pending',
        plays: Number(s.plays) || 0,
        uses_count: Number(s.uses_count) || 0,
        created_at: s.created_at || null,
        reports_count: reportCounts.get(s.id) || 0,
        latest_report: reportReasons.get(s.id) || '',
      };
    });

    if (safeFilter === 'reported') {
      enriched = enriched.filter((s) => s.reports_count > 0);
    }

    res.json({ songs: enriched, tableReady: true });
  } catch {
    res.status(502).json({ error: 'Could not load Studio songs right now.' });
  }
});

app.post('/api/admin/songs/review', requireAuth, requireAdmin, async (req, res) => {
  const songId = String(req.body?.songId || '').trim();
  const action = String(req.body?.action || '').trim().toLowerCase();
  if (!UUID_RE.test(songId)) {
    return res.status(400).json({ error: 'Invalid song ID.' });
  }
  if (action !== 'approve' && action !== 'reject' && action !== 'delete') {
    return res.status(400).json({ error: 'Action must be approve, reject, or delete.' });
  }
  try {
    if (action === 'delete') {
      const del = await sbJson(
        `songs?id=eq.${encodeURIComponent(songId)}`,
        req.accessToken,
        {
          method: 'DELETE',
          headers: { Prefer: 'return=representation' },
        }
      );
      if (!del.ok) {
        const isPerm = del.status === 403 || del.data?.code === '42501';
        return res.status(isPerm ? 403 : 502).json({
          error: del.data?.code === '42501'
            ? 'Permission denied for table songs. Run the Studio SQL GRANT statements in Supabase SQL Editor.'
            : (del.data?.message || 'Could not delete song. Check admin RLS policy in Supabase.'),
        });
      }
      return res.json({ ok: true, songId, action: 'delete', deleted: true });
    }

    const nextStatus = action === 'approve' ? 'approved' : 'rejected';
    const patch = await sbJson(
      `songs?id=eq.${encodeURIComponent(songId)}`,
      req.accessToken,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: { status: nextStatus },
      }
    );
    if (!patch.ok) {
      const isPerm = patch.status === 403 || patch.data?.code === '42501';
      return res.status(isPerm ? 403 : 502).json({
        error: patch.data?.code === '42501'
          ? 'Permission denied for table songs. Run the Studio SQL GRANT statements in Supabase SQL Editor.'
          : (patch.data?.message || 'Could not update song status. Check admin RLS policy in Supabase.'),
      });
    }
    const updated = Array.isArray(patch.data) ? patch.data[0] : null;
    if (!updated) {
      return res.status(404).json({ error: 'Song not found or update blocked by RLS.' });
    }
    res.json({ ok: true, songId, status: nextStatus });
  } catch {
    res.status(502).json({ error: 'Could not review song right now.' });
  }
});

/* Return JSON 404 for unknown API paths */
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.get('/', (_req, res) => {
  res.sendFile(indexPath);
});

app.use((_req, res) => {
  res.sendFile(indexPath);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Vibez Kingdom listening on http://0.0.0.0:${PORT}`);
});
