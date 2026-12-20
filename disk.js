// Each installation writes its own replica. Never replace another device's file.
const DiskSync = (() => {
  const client_id = "1ad064d68e7e40639e38033cd5095482";
  const api = "https://cloud-api.yandex.net/v1/disk/resources";
  const enc = new TextEncoder();
  const hash = async (s) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  const b64 = (a) =>
    btoa(String.fromCharCode(...a))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const json = (v) =>
    JSON.stringify(v, (_, o) =>
      o && typeof o === "object" && !Array.isArray(o)
        ? Object.fromEntries(
            Object.keys(o)
              .sort()
              .map((k) => [k, o[k]]),
          )
        : o,
    );
  const eq = (x, y) => json(x) === json(y);
  const fail = (s) => {
    throw new Error(s);
  };
  const check = (r) => {
    if (!r.ok)
      fail(
        {
          401: "Войдите в Яндекс повторно.",
          403: "Нет доступа к папке приложения.",
          429: "Яндекс ограничил частоту запросов. Повторим позже.",
          507: "Недостаточно места на Диске.",
        }[r.status] || "Яндекс Диск, ошибка " + r.status,
      );
    return r;
  };
  async function auth() {
    const verifier = b64(crypto.getRandomValues(new Uint8Array(48)));
    return {
      verifier,
      url:
        "https://oauth.yandex.ru/authorize?" +
        new URLSearchParams({
          response_type: "code",
          client_id,
          redirect_uri: "https://oauth.yandex.ru/verification_code",
          code_challenge: b64(await hash(verifier)),
          code_challenge_method: "S256",
          force_confirm: "yes",
        }),
    };
  }
  async function redeem(code, verifier) {
    if (typeof code !== "string" || !/^[A-Za-z0-9._~-]{1,2048}$/.test(code) || !verifier)
      fail("Запросите новый код Яндекса и вставьте его полностью.");
    let r = await fetch("https://oauth.yandex.ru/token", {
      method: "POST",
      credentials: "omit",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: "https://oauth.yandex.ru/verification_code",
        client_id,
      }),
      signal: AbortSignal.timeout(20000),
    });
    let body = await r.json();
    if (!r.ok || !body.access_token)
      fail("Яндекс отклонил код. Запросите новый код и повторите вход.");
    return body.access_token;
  }
  async function drive(token, path, suffix = "", params = {}) {
    let r = await fetch(
      api +
        suffix +
        "?" +
        new URLSearchParams({ path: "app:/" + path, ...params }),
      {
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        headers: { Authorization: "OAuth " + token },
        signal: AbortSignal.timeout(20000),
      },
    );
    return check(r).json();
  }
  async function transfer(token, path, data) {
    const put = data !== undefined;
    const { href } = await drive(
      token,
      path,
      put ? "/upload" : "/download",
      put ? { overwrite: "true" } : {},
    );
    const u = new URL(href);
    if (
      u.protocol !== "https:" ||
      !/(^|\.)yandex\.(net|ru|com)$/.test(u.hostname)
    )
      fail("Неизвестный адрес передачи файла.");
    const r = check(
      await fetch(u, {
        method: put ? "PUT" : "GET",
        credentials: "omit",
        cache: "no-store",
        body: put
          ? new Blob([json(data)], { type: "application/json" })
          : undefined,
        signal: AbortSignal.timeout(28000),
      }),
    );
    if (put) {
      if (r.status === 202)
        fail("Диск ещё сохраняет файл. Повторите проверку позже.");
      return;
    }
    return r.json();
  }
  const valid = (t) =>
    t &&
    typeof t.id === "string" &&
    /^[\w-]{1,128}$/.test(t.id) &&
    typeof t.subject === "string" &&
    typeof t.task === "string" &&
    typeof t.date === "string" &&
    Array.isArray(t.files) &&
    t.files.every(
      (f) =>
        typeof f.name === "string" &&
        typeof f.data === "string" &&
        /^data:[^,]*;base64,/.test(f.data),
    );
  function validate(d, key) {
    if (
      !d ||
      d.v !== 1 ||
      d.key !== key ||
      !Array.isArray(d.records) ||
      !d.records.every(
        (r) =>
          typeof r.id === "string" &&
          Number.isSafeInteger(r.time) &&
          typeof r.node === "string" &&
          (r.value === null || (valid(r.value) && r.value.id === r.id)),
      ) ||
      !["history", "updates"].every(
        (k) =>
          Array.isArray(d[k]) &&
          d[k].every(
            (x) =>
              x &&
              typeof x.at === "string" &&
              typeof x.subject === "string" &&
              typeof x.date === "string" &&
              (!x.url ||
                (typeof x.url === "string" &&
                  x.url.startsWith("https://r.farmkolledg.ru/"))),
          ),
      )
    )
      fail("Неверный формат копии. Локальные данные сохранены.");
    return d;
  }
  async function remote(token, key, cache = {}) {
    let prefix = "ifk42-" + key + "-",
      docs = [],
      versions = {},
      offset = 0;
    for (;;) {
      const page = (await drive(token, "", "", { limit: 100, offset }))
        ._embedded;
      if (!page?.items) fail("Не удалось получить список файлов.");
      for (let f of page.items.filter(
        (x) =>
          x.type === "file" &&
          x.name.startsWith(prefix) &&
          x.name.endsWith(".json"),
      )) {
        const ver = f.md5 || f.sha256;
        if (ver && cache[f.name] === ver) {
          versions[f.name] = ver;
          continue;
        }
        docs.push(validate(await transfer(token, f.name), key));
        if (ver) versions[f.name] = ver;
      }
      offset += page.items.length;
      if (!page.items.length || offset >= page.total) break;
    }
    return { docs, versions };
  }
  function union(arr) {
    return [...new Map(arr.map((x) => [json(x), x])).values()].sort((a, b) =>
      b.at.localeCompare(a.at),
    );
  }
  async function combine(
    account,
    node,
    list,
    prior,
    docs,
    events,
    now = Date.now(),
  ) {
    const key = b64(await hash(account)).slice(0, 22);
    const records = new Map(),
      old = new Map((prior?.records || []).map((x) => [x.id, x]));
    const digest = async (t) => b64(await hash(json(t)));
    let dirty = false;
    for (const value of list) {
      if (!valid(value))
        fail("Не распознано одно из заданий. Сохраните резервную копию.");
      const id = value.id,
        prev = old.get(id),
        same = prev?.digest === (await digest(value));
      if (!same) dirty = true;
      records.set(id, {
        id,
        value,
        time: same ? prev.time : Math.max(now, (prev?.time || 0) + 1),
        node: same ? prev.node : node,
      });
    }
    for (const prev of old.values())
      if (!records.has(prev.id)) {
        if (prev.digest) dirty = true;
        records.set(
          prev.id,
          prev.digest
            ? {
                id: prev.id,
                value: null,
                time: Math.max(now, prev.time + 1),
                node,
              }
            : { id: prev.id, value: null, time: prev.time, node: prev.node },
        );
      }
    for (const doc of docs)
      for (const r of doc.records) {
        let a = records.get(r.id);
        if (!a || r.time > a.time || (r.time === a.time && r.node > a.node))
          records.set(r.id, r);
      }
    const rows = [...records.values()];
    const doc = {
      v: 1,
      key,
      records: rows,
      history: union([events.history, ...docs.map((x) => x.history)].flat()),
      updates: union(
        [events.updates, ...docs.map((x) => x.updates)].flat(),
      ).slice(0, 200),
      seen: [
        events.seen,
        ...docs.map((d) => (typeof d.seen === "string" ? d.seen : "")),
      ]
        .sort()
        .at(-1),
    };
    const eventHash = await digest([doc.history, doc.updates, doc.seen]);
    const meta = {
      eventHash,
      records: await Promise.all(
        rows.map(async (r) => ({
          id: r.id,
          time: r.time,
          node: r.node,
          digest: r.value ? await digest(r.value) : "",
        })),
      ),
    };
    return {
      doc,
      meta,
      list: rows.map((r) => r.value).filter(Boolean),
      dirty: dirty || prior?.eventHash !== eventHash,
    };
  }
  return {
    auth,
    redeem,
    remote,
    combine,
    transfer,
    eq,
    key: async (account) => b64(await hash(account)).slice(0, 22),
  };
})();
