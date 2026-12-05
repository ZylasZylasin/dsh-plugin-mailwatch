/**
 * 宿主可选能力探测。
 *
 * cordis 的 ctx 是 Proxy：**读一个没写进 `inject` 的服务属性会直接抛**
 * `cannot get property "x" without inject`；而把名字写进 `inject` 又会让插件在
 * 缺少该服务的宿主上**永远不激活**（用户看到的是「装上了但完全没反应」）。
 *
 * 所以凡是「宿主可能有、也可能没有」的能力，一律用 `ctx.get(name)` 在**用到的那一刻**
 * 惰性取，绝不缓存 null —— 服务晚于插件加载就绪时，缓存 null 会让下拉永远为空。
 */

/** 安全取一个服务；取不到返回 undefined，绝不抛。 */
export function service(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
      // strict 模式看不到时，再放宽一次（服务可能由外层 scope 提供）
      const loose = ctx.get(name, false)
      if (loose !== undefined && loose !== null) return loose
    }
  } catch { /* 该宿主没有这个服务 */ }
  try {
    const direct = ctx[name]
    if (direct !== undefined && direct !== null) return direct
  } catch { /* 未 inject，读属性会抛 */ }
  // 最后试根上下文：插件 ctx 常常是 scoped 的，服务挂在 root 上。
  try {
    const root = ctx.root
    if (root !== undefined && root !== null && root !== ctx) {
      if (typeof root.get === 'function') {
        const value = root.get(name)
        if (value !== undefined && value !== null) return value
        const loose = root.get(name, false)
        if (loose !== undefined && loose !== null) return loose
      }
      const viaRoot = root[name]
      if (viaRoot !== undefined && viaRoot !== null) return viaRoot
    }
  } catch { /* 同上 */ }
  return undefined
}

/** 取对象上的方法，Proxy/getter 抛错时按「没有」处理。 */
export function methodOf(target, name) {
  if (target === undefined || target === null) return null
  try {
    const fn = target[name]
    return typeof fn === 'function' ? fn : null
  } catch {
    return null
  }
}

/** 宿主当前注册了哪些服务（仅用于把诊断信息回给面板，失败就返回空）。 */
export function serviceNames(ctx) {
  const out = new Set()
  const push = (key) => {
    const name = String(key)
    if (name !== '' && !name.startsWith('_')) out.add(name)
  }
  try {
    const store = ctx?.reflect?.store
    if (store instanceof Map) {
      for (const key of store.keys()) push(key)
    } else if (store !== undefined && store !== null && typeof store === 'object') {
      for (const key of Object.keys(store)) push(key)
    }
  } catch { /* 结构随版本变化，取不到就算了 */ }
  try {
    if (typeof ctx?.reflect?.keys === 'function') {
      for (const key of ctx.reflect.keys()) push(key)
    }
  } catch { /* 同上 */ }
  return [...out].sort()
}
