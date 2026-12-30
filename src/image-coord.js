import * as dshLlm from '@deepseek-ai/dsh-llm';

const positiveSafeInteger = value => Number.isSafeInteger(value) && value > 0;

// Older hosts do not return the original attachment reference.
export function matchesImageReference(expectedId, request, attachment) {
  try {
    const original = request?.attachment;
    if (original === undefined) return attachment?.attachmentId === expectedId;
    if (typeof expectedId !== 'string' || !expectedId.trim()) return false;
    return original !== null && typeof original === 'object'
      && original.attachmentId === expectedId;
  } catch { return false; }
}

// Reuse the host SDK's coordinate conversion, but keep only its trailing notice so the handle
// prefix (names, ids, private paths) never enters the wire text.
export function imageResizeNotice(ref, width, height) {
  if (typeof dshLlm.requestImageHandleText !== 'function') return '';
  let spaceWidth, spaceHeight;
  try {
    const space = ref?.coordinateSpace;
    spaceWidth = space?.width;
    spaceHeight = space?.height;
  } catch { return ''; }
  if (!positiveSafeInteger(width) || !positiveSafeInteger(height)
    || !positiveSafeInteger(spaceWidth) || !positiveSafeInteger(spaceHeight)
    || (width === spaceWidth && height === spaceHeight)) return '';
  let handle;
  try { handle = dshLlm.requestImageHandleText(ref, { width, height }); } catch { return ''; }
  if (typeof handle !== 'string' || !handle.endsWith('</image_resize_notice>')) return '';
  const start = handle.lastIndexOf('<image_resize_notice>');
  if (start < 0 || (start > 0 && handle[start - 1] !== '\n')) return '';
  const notice = handle.slice(start);
  return notice.includes('\n') ? '' : notice;
}
