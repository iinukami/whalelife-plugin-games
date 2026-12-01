/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
const maxBytes = 4 * 1024 * 1024;
const signatures = new Map([
  ['image/png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
  ['image/jpeg', Buffer.from([255, 216, 255])],
]);

export function supportsFrameService(binding) {
  return Boolean(binding && !binding.signal.aborted &&
    ['status', 'offerMedia', 'prepare', 'release'].every(name => typeof binding.service?.[name] === 'function'));
}

export function supportsFrameStatus(status) {
  return status?.serviceVersion === '1.0.0' && status.mediaPreparation === true && status.mainModelViewing === true &&
    (status.localVision === undefined || status.localVision?.backend === 'main');
}

function imageBytes(frame) {
  const signature = signatures.get(frame?.mime);
  const encoded = frame?.base64;
  if (!signature || typeof encoded !== 'string' || !encoded.length || encoded.length > 4 * Math.ceil(maxBytes / 3)) {
    throw Error('invalid game frame');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > maxBytes || !bytes.subarray(0, signature.length).equals(signature) ||
      bytes.toString('base64') !== encoded) throw Error('invalid game image');
  return bytes;
}

export async function prepareGameFrame(binding, {sessionId, getFrame, signal}) {
  try {
    if (!supportsFrameService(binding) || !sessionId) throw Error('unavailable');
    const service = binding.service;
    const active = AbortSignal.any([binding.signal, signal]);
    async function checkMode() {
      active.throwIfAborted();
      if (!supportsFrameStatus(await service.status())) throw Error('unavailable');
      active.throwIfAborted();
    }
    await checkMode();
    const frame = await getFrame(active);
    active.throwIfAborted();
    imageBytes(frame);
    const offered = await service.offerMedia({sessionId, mime:frame.mime, base64:frame.base64}, {signal:active});
    if (typeof offered?.mediaRef !== 'string' || !offered.mediaRef) throw Error('invalid media reference');
    const media = {sessionId, mediaRef:offered.mediaRef};
    let part;
    try {
      active.throwIfAborted();
      if (offered.info?.kind !== 'image' || offered.info.mime !== frame.mime) throw Error('expected still frame');
      const prepared = await service.prepare(media, {signal:active});
      active.throwIfAborted();
      if (prepared?.mediaRef !== media.mediaRef || prepared.images?.length !== 1) throw Error('expected single frame');
      const image = prepared.images[0];
      part = {type:'image', mimeType:image.mime, data:imageBytes(image), detail:prepared.detail === 'detail' ? 'high' : 'low'};
    } finally {
      // Revocation cancels the read but the live provider can still dispose of its temporary media.
      if (!binding.signal.aborted) await service.release(media, {signal:binding.signal});
    }
    await checkMode();
    return [part];
  } catch {
    throw Error('本回合未能读取游戏画面，请检查游戏授权和视听插件的主模型看图设置');
  }
}
