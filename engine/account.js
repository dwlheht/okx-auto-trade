// engine/account.js
// 账户绑定：用户只填 OKX 账户 UID，插件调官方 `okx account config` 读回真实 uid 做比对。
// 这样用户不需要理解 ~/.okx/config.toml 里的 [profile.xxx] 概念。
//
// 原则：
//   - 不读凭据、不存凭据；只读官方 CLI 已鉴权后返回的账户身份字段。
//   - 比对不一致 → 绑定失败，配置一字不改。
//   - 校验通过后把 perm（API Key 权限）、mainUid、label 回填进配置，
//     其中 perm 直接派生 account.permissions，不再让用户手填一句「权限说明」。
import { account } from './okx.js';

// OKX UID 是纯数字（实测 18 位，如 545723105948661575）。
export const UID_PATTERN = /^[0-9]{6,32}$/;

export function isValidUid(v) {
  return UID_PATTERN.test(String(v ?? '').trim());
}

// 把 `okx account config` 的返回归一成单条账户对象。
// 官方 --json 顶层就是数组；也兼容 {data:[...]} 这层包装。
export function parseAccountIdentity(data) {
  let row = null;
  if (Array.isArray(data)) row = data[0];
  else if (data && Array.isArray(data.data)) row = data.data[0];
  else if (data && typeof data === 'object') row = data;
  if (!row || typeof row !== 'object') return null;
  return {
    uid: row.uid != null ? String(row.uid) : '',
    mainUid: row.mainUid != null ? String(row.mainUid) : '',
    perm: row.perm != null ? String(row.perm) : '',
    label: row.label != null ? String(row.label) : '',
    acctLv: row.acctLv != null ? String(row.acctLv) : '',
    posMode: row.posMode != null ? String(row.posMode) : '',
    kycLv: row.kycLv != null ? String(row.kycLv) : '',
    settleCcy: row.settleCcy != null ? String(row.settleCcy) : '',
    ip: row.ip != null ? String(row.ip) : '',
  };
}

// 只读：问官方 CLI「你这把 key 是谁的」。
export function readIdentity(config) {
  const r = account.config(config);
  if (!r.ok) return { ok: false, error: r.error || '读取账户信息失败' };
  const id = parseAccountIdentity(r.data);
  if (!id) return { ok: false, error: '账户信息为空（官方 CLI 未返回 uid）' };
  if (!id.uid) return { ok: false, error: '账户信息里没有 uid 字段' };
  return { ok: true, identity: id };
}

// 由真实 API Key 权限派生一句「账户权限」说明（不是假设，是读回来的）。
export function permissionsSummary(id) {
  const perms = String(id?.perm || '').split(',').map((s) => s.trim()).filter(Boolean);
  const cn = { read_only: '只读', trade: '交易', withdraw: '提现', transfer: '划转' };
  const readable = perms.map((p) => `${p}（${cn[p] || '未分类'}）`).join('、') || '未返回权限';
  const risk = perms.includes('withdraw') || perms.includes('transfer')
    ? '含资金划出权限，建议在 OKX 收回'
    : '无提现/划转权限';
  const ipNote = id?.ip ? `IP 白名单：${id.ip}` : 'IP 白名单：未设置';
  const mainNote = id?.mainUid && id.mainUid === id.uid ? '主账户' : `子账户（主账户 ${id?.mainUid || '未知'}）`;
  return `API Key 权限 ${readable}；${risk}；${ipNote}；${mainNote}`;
}

// 绑定校验：用户填的 uid 必须与官方 CLI 读回的 uid 一致。
// 返回 { ok, identity?, error?, mismatched? }；不在这里写盘（由调用方决定）。
export function verifyBinding(config, claimedUid) {
  const want = String(claimedUid ?? '').trim();
  if (!isValidUid(want)) {
    return { ok: false, error: 'UID 格式不对：应为 6-32 位纯数字（OKX 账户 UID）' };
  }
  const r = readIdentity(config);
  if (!r.ok) return { ok: false, error: r.error };
  const id = r.identity;
  if (id.uid !== want) {
    return {
      ok: false,
      mismatched: true,
      actualUid: id.uid,
      error: `UID 不一致：你填的是 ${want}，但这把 API Key 属于账户 ${id.uid}。`
        + '请确认填的是当前 ~/.okx/config.toml 里那把 key 所属账户的 UID。',
    };
  }
  return { ok: true, identity: id, permissions: permissionsSummary(id) };
}

// 把校验通过的身份写进 account 段（纯函数，返回新的 account 对象）。
export function withBinding(accountCfg, identity, permissions) {
  return {
    ...(accountCfg || {}),
    uid: String(identity.uid),
    mainUid: String(identity.mainUid || ''),
    perm: String(identity.perm || ''),
    label: String(identity.label || ''),
    permissions: permissions || permissionsSummary(identity),
    verifiedAt: new Date().toISOString(),
  };
}

// 门禁用：账户段是否已经「填了 uid 且校验通过」。
export function accountBound(config) {
  const a = config?.account || {};
  const uidOk = isValidUid(a.uid);
  const verified = !!a.verifiedAt && String(a.uid) === String(a.mainUid || a.uid);
  return { bound: uidOk && verified && !String(a.permissions || '').includes('[待补充'), uidOk, verified };
}
