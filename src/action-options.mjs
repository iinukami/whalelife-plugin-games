/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
export const actionOptionInstruction = 'view.actionOptions 的 values 是[值,含义]，allowed 是[基础动作id,可选值列表]，details 是[基础动作id,值,该组合的说明]。选参数时随 action 一起返回 "actionOption":"值"，省略则只执行原动作。';

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function packetBytes(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

// The game supplies exact legal IDs. Never attempt to interpret or concatenate them.
// Return null for the entire optional projection if it would hide an action or its public data.
export function compactActionOptions(actions, spec) {
  try {
    if (!nonempty(spec?.parameter) || !Array.isArray(spec.variants) || !spec.variants.length ||
        !Array.isArray(actions) || spec.variants.length >= actions.length) return null;
    const legal = new Map();
    for (const action of actions) {
      if (!nonempty(action?.id) || !nonempty(action.label) || legal.has(action.id)) return null;
      legal.set(action.id, action);
    }
    const variantIds = new Set();
    const meanings = new Map();
    const byBase = new Map();
    const details = [];
    for (const {id, base, value, label} of spec.variants) {
      const variant = legal.get(id);
      const basic = legal.get(base);
      if (!variant || !basic || !nonempty(value) || !nonempty(label) || variantIds.has(id)) return null;
      if (Object.keys(variant).some(key => key !== 'id' && key !== 'label')) return null;
      if (meanings.has(value) && meanings.get(value) !== label) return null;
      if (!byBase.has(base)) byBase.set(base, new Map());
      const options = byBase.get(base);
      if (options.has(value)) return null;
      options.set(value, id);
      variantIds.add(id);
      meanings.set(value, label);
      if (variant.label !== basic.label + '，' + label) details.push([base, value, variant.label]);
    }
    for (const base of byBase.keys()) if (variantIds.has(base)) return null;
    const basicActions = actions.filter(action => !variantIds.has(action.id));
    const actionOptions = {
      parameter: spec.parameter,
      values: [...meanings],
      allowed: [...byBase].map(([base, options]) => [base, [...options.keys()]]),
      ...(details.length ? {details} : {}),
    };
    const compact = {actions:basicActions, actionOptions};
    // Compare the actual UTF-8 packet, including the extra text that teaches the reply format.
    if (packetBytes(compact) + packetBytes(actionOptionInstruction) - 2 >= packetBytes({actions})) return null;
    return {...compact, resolve:(base, value) => byBase.get(base)?.get(value)};
  } catch {
    return null;
  }
}
