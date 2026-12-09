// The Learned Painter: static pages from ./public, plus a small API for
// projects and photos. Photo files live in Workers KV, records in D1.

const COOKIE = "tlp_session";
const SESSION_DAYS = 30;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
// Workers KV free plan
const KV_STORAGE_LIMIT = 1024 ** 3;   // 1 GB
const KV_DAILY_WRITE_LIMIT = 1000;    // writes + deletes, reset 00:00 UTC

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path.startsWith("/api/")) return await api(request, env, url);

      if (path.startsWith("/img/")) return await image(request, env, path);

      if (path.startsWith("/p/")) {
        return env.ASSETS.fetch(new Request(new URL("/project", url), request));
      }

      if (path === "/admin" || path.startsWith("/admin/")) {
        const res = await env.ASSETS.fetch(new Request(new URL("/admin/", url), request));
        const out = new Response(res.body, res);
        out.headers.set("X-Robots-Tag", "noindex, nofollow");
        out.headers.set("Cache-Control", "no-store");
        return out;
      }

      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(err);
      return json({ error: "Something went wrong on the server." }, 500);
    }
  },
};

// ---------- images ----------

async function image(request, env, path) {
  // /img/<key>/<full|thumb>
  const m = path.match(/^\/img\/([a-f0-9-]{36})\/(full|thumb)$/);
  if (!m) return new Response("Not found", { status: 404 });
  const { value, metadata } = await env.PHOTOS.getWithMetadata(`${m[1]}/${m[2]}`, "stream");
  if (!value) return new Response("Not found", { status: 404 });
  return new Response(value, {
    headers: {
      "Content-Type": metadata?.type || "image/webp",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

// ---------- API ----------

async function api(request, env, url) {
  const method = request.method;
  const parts = url.pathname.replace(/^\/api\//, "").split("/").filter(Boolean);

  // Public reads
  if (method === "GET" && parts[0] === "projects" && parts.length === 1) {
    return json({ projects: await listProjects(env) });
  }
  if (method === "GET" && parts[0] === "projects" && parts.length === 2) {
    const project = await getProject(env, parts[1]);
    return project ? json(project) : json({ error: "Project not found." }, 404);
  }

  // Session
  if (method === "POST" && parts[0] === "login") return login(request, env);
  if (method === "POST" && parts[0] === "logout") {
    return json({ ok: true }, 200, { "Set-Cookie": `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` });
  }
  if (method === "GET" && parts[0] === "me") {
    return json({ admin: await isAdmin(request, env) });
  }

  // Everything below changes data: admin only, same-origin only
  if (!(await isAdmin(request, env))) return json({ error: "Please log in." }, 401);
  if (!sameOrigin(request, url)) return json({ error: "Bad origin." }, 403);

  const id = Number(parts[1]);

  if (parts[0] === "projects") {
    if (method === "POST" && parts.length === 1) return createProject(request, env);
    if (method === "PATCH" && parts.length === 2) return updateProject(request, env, id);
    if (method === "DELETE" && parts.length === 2) return deleteProject(env, id);
    if (method === "POST" && parts[2] === "photos") return uploadPhoto(request, env, id);
    if (method === "POST" && parts[2] === "order") return reorderPhotos(request, env, id);
  }
  if (parts[0] === "project-order" && method === "POST") return reorderProjects(request, env);
  if (parts[0] === "stats" && method === "GET") return stats(env);
  if (parts[0] === "photos") {
    if (method === "PATCH") return updatePhoto(request, env, id);
    if (method === "DELETE") return deletePhoto(env, id);
  }

  return json({ error: "Not found." }, 404);
}

async function listProjects(env) {
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.slug, p.title, p.description, p.position,
            COALESCE(c.key, (SELECT key FROM photos WHERE project_id = p.id ORDER BY position, id LIMIT 1)) AS cover,
            (SELECT COUNT(*) FROM photos WHERE project_id = p.id) AS photo_count
       FROM projects p
       LEFT JOIN photos c ON c.id = p.cover_photo_id
      ORDER BY p.position, p.id DESC`
  ).all();
  return results;
}

async function getProject(env, slugOrId) {
  const project = await env.DB.prepare(
    "SELECT id, slug, title, description, cover_photo_id FROM projects WHERE slug = ?1 OR id = ?1"
  ).bind(slugOrId).first();
  if (!project) return null;
  const { results } = await env.DB.prepare(
    "SELECT id, key, caption, width, height, position FROM photos WHERE project_id = ? ORDER BY position, id"
  ).bind(project.id).all();
  project.photos = results;
  return project;
}

async function createProject(request, env) {
  const body = await readJson(request);
  const title = clean(body.title, 120);
  if (!title) return json({ error: "Give the project a title." }, 400);
  const description = clean(body.description, 4000);

  let slug = slugify(title) || "project";
  const base = slug;
  for (let n = 2; await env.DB.prepare("SELECT 1 FROM projects WHERE slug = ?").bind(slug).first(); n++) {
    slug = `${base}-${n}`;
  }
  const min = await env.DB.prepare("SELECT COALESCE(MIN(position), 0) - 1 AS p FROM projects").first();
  const row = await env.DB.prepare(
    "INSERT INTO projects (slug, title, description, position) VALUES (?, ?, ?, ?) RETURNING id, slug"
  ).bind(slug, title, description, min.p).first();
  return json(row, 201);
}

async function updateProject(request, env, id) {
  const body = await readJson(request);
  const project = await env.DB.prepare("SELECT * FROM projects WHERE id = ?").bind(id).first();
  if (!project) return json({ error: "Project not found." }, 404);

  const title = body.title !== undefined ? clean(body.title, 120) : project.title;
  if (!title) return json({ error: "The title can't be empty." }, 400);
  const description = body.description !== undefined ? clean(body.description, 4000) : project.description;
  let cover = project.cover_photo_id;
  if (body.cover_photo_id !== undefined) {
    cover = body.cover_photo_id === null ? null : Number(body.cover_photo_id);
    if (cover !== null) {
      const ok = await env.DB.prepare("SELECT 1 FROM photos WHERE id = ? AND project_id = ?").bind(cover, id).first();
      if (!ok) return json({ error: "That photo isn't in this project." }, 400);
    }
  }
  await env.DB.prepare("UPDATE projects SET title = ?, description = ?, cover_photo_id = ? WHERE id = ?")
    .bind(title, description, cover, id).run();
  return json({ ok: true });
}

async function deleteProject(env, id) {
  const { results } = await env.DB.prepare("SELECT key FROM photos WHERE project_id = ?").bind(id).all();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM photos WHERE project_id = ?").bind(id),
    env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(id),
  ]);
  await Promise.all(results.flatMap((r) => [env.PHOTOS.delete(`${r.key}/full`), env.PHOTOS.delete(`${r.key}/thumb`)]));
  await countWrites(env, results.length * 2);
  return json({ ok: true });
}

async function uploadPhoto(request, env, projectId) {
  const project = await env.DB.prepare("SELECT id FROM projects WHERE id = ?").bind(projectId).first();
  if (!project) return json({ error: "Project not found." }, 404);

  const form = await request.formData();
  const full = form.get("full");
  const thumb = form.get("thumb");
  if (!(full instanceof File) || !(thumb instanceof File)) return json({ error: "No photo received." }, 400);
  for (const f of [full, thumb]) {
    if (!/^image\/(webp|jpeg|png)$/.test(f.type)) return json({ error: "Photos must be WebP, JPEG or PNG." }, 400);
    if (f.size > MAX_UPLOAD_BYTES) return json({ error: "That photo is too large." }, 400);
  }

  const key = crypto.randomUUID();
  await Promise.all([
    env.PHOTOS.put(`${key}/full`, full.stream(), { metadata: { type: full.type } }),
    env.PHOTOS.put(`${key}/thumb`, thumb.stream(), { metadata: { type: thumb.type } }),
  ]);
  await countWrites(env, 2);

  const max = await env.DB.prepare("SELECT COALESCE(MAX(position), 0) + 1 AS p FROM photos WHERE project_id = ?")
    .bind(projectId).first();
  const row = await env.DB.prepare(
    `INSERT INTO photos (project_id, key, caption, width, height, position, bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id, key, caption, width, height, position`
  ).bind(
    projectId, key, clean(form.get("caption"), 500),
    toInt(form.get("width")), toInt(form.get("height")), max.p, full.size + thumb.size
  ).first();
  return json(row, 201);
}

async function updatePhoto(request, env, id) {
  const body = await readJson(request);
  const res = await env.DB.prepare("UPDATE photos SET caption = ? WHERE id = ?")
    .bind(clean(body.caption, 500), id).run();
  return res.meta.changes ? json({ ok: true }) : json({ error: "Photo not found." }, 404);
}

async function deletePhoto(env, id) {
  const photo = await env.DB.prepare("SELECT key FROM photos WHERE id = ?").bind(id).first();
  if (!photo) return json({ error: "Photo not found." }, 404);
  await env.DB.batch([
    env.DB.prepare("UPDATE projects SET cover_photo_id = NULL WHERE cover_photo_id = ?").bind(id),
    env.DB.prepare("DELETE FROM photos WHERE id = ?").bind(id),
  ]);
  await Promise.all([env.PHOTOS.delete(`${photo.key}/full`), env.PHOTOS.delete(`${photo.key}/thumb`)]);
  await countWrites(env, 2);
  return json({ ok: true });
}

async function reorderPhotos(request, env, projectId) {
  const { ids } = await readJson(request);
  if (!Array.isArray(ids)) return json({ error: "Expected a list of photo ids." }, 400);
  await env.DB.batch(ids.map((pid, i) =>
    env.DB.prepare("UPDATE photos SET position = ? WHERE id = ? AND project_id = ?").bind(i, Number(pid), projectId)
  ));
  return json({ ok: true });
}

async function reorderProjects(request, env) {
  const { ids } = await readJson(request);
  if (!Array.isArray(ids)) return json({ error: "Expected a list of project ids." }, 400);
  await env.DB.batch(ids.map((pid, i) =>
    env.DB.prepare("UPDATE projects SET position = ? WHERE id = ?").bind(i, Number(pid))
  ));
  return json({ ok: true });
}

// ---------- storage stats ----------

async function stats(env) {
  const today = new Date().toISOString().slice(0, 10);
  const [totals, usage] = await env.DB.batch([
    env.DB.prepare("SELECT COUNT(*) AS photos, COALESCE(SUM(bytes), 0) AS bytes, (SELECT COUNT(*) FROM projects) AS projects FROM photos"),
    env.DB.prepare("SELECT kv_writes FROM usage WHERE day = ?").bind(today),
  ]);
  const t = totals.results[0];
  const writes = usage.results[0]?.kv_writes || 0;
  return json({
    projects: t.projects,
    photos: t.photos,
    photo_bytes: t.bytes,
    photo_bytes_limit: KV_STORAGE_LIMIT,
    db_bytes: totals.meta.size_after ?? null,
    writes_today: writes,
    writes_limit: KV_DAILY_WRITE_LIMIT,
    uploads_left_today: Math.max(0, Math.floor((KV_DAILY_WRITE_LIMIT - writes) / 2)),
  });
}

async function countWrites(env, n) {
  if (!n) return;
  const today = new Date().toISOString().slice(0, 10);
  await env.DB.prepare(
    "INSERT INTO usage (day, kv_writes) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET kv_writes = kv_writes + excluded.kv_writes"
  ).bind(today, n).run();
}

// ---------- auth ----------

async function login(request, env) {
  if (!env.ADMIN_PASSWORD) return json({ error: "The admin password hasn't been set up yet." }, 503);
  const { password } = await readJson(request);
  const ok = typeof password === "string" && (await safeEqual(password, env.ADMIN_PASSWORD));
  if (!ok) {
    await new Promise((r) => setTimeout(r, 1200)); // slow down guessing
    return json({ error: "Wrong password." }, 401);
  }
  const exp = Date.now() + SESSION_DAYS * 864e5;
  const token = `${exp}.${await sign(String(exp), env.ADMIN_PASSWORD)}`;
  return json({ ok: true }, 200, {
    "Set-Cookie": `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`,
  });
}

async function isAdmin(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)\\.([A-Za-z0-9_-]+)`));
  if (!m || Number(m[1]) < Date.now()) return false;
  return safeEqual(m[2], await sign(m[1], env.ADMIN_PASSWORD));
}

function sameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  return !origin || origin === url.origin;
}

async function sign(data, secret) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([a, b].map((s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
  return crypto.subtle.timingSafeEqual(ha, hb);
}

// ---------- helpers ----------

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}

async function readJson(request) {
  try { return (await request.json()) || {}; } catch { return {}; }
}

function clean(v, max) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function toInt(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function slugify(s) {
  return s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}
