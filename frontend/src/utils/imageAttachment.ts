// F03 图片附件处理：粘贴/拖拽进来的 File → base64 附件。
//
// 管道原则：不做内容层限制——张数、单张体积、MIME 白名单、对原图的静默重编码
// 一律没有。原图原样随 prompt 帧发给后端转交 agent，发多大、发几张由用户决定
// （唯一的硬约束是 WebSocket 管道口径，由后端显式报错，见 src/ws/acp.rs）。
//
// 唯一的额外产物是缩略图：只用于落库与预览/气泡渲染。这些地方显示尺寸只有几十
// 到几百 px，没必要让浏览器为它解码整张原图的位图（4000×3000 的照片 ≈ 46MB）。

import { readAsDataUrl } from './readFile'

export interface ImageAttachment {
  /** 本地唯一 id，供缩略图列表 key/移除用。 */
  id: string
  /** Base64 数据（不含 data URI 前缀），随 prompt 帧发给后端。 */
  data: string
  mimeType: string
  /**
   * 落库与历史渲染用的缩略图。生成失败时缺省，后端回退存原图。
   * 自带 mimeType：编码格式由生成方决定，接收方不做假设。
   */
  thumb?: ImageThumb
}

export interface ImageThumb {
  data: string
  mimeType: string
}

/** 缩略图目标长边：气泡 240×200，480 在 @2x 屏也够。 */
const THUMB_MAX_DIMENSION = 480
const THUMB_JPEG_QUALITY = 0.7

/**
 * 为 agent 侧内联图片生成缩略图时的输入上限（base64 字符数）。
 *
 * 图片内容由 agent 决定（AGENTS §8 / performance-and-safety §P4）：几十 MB 的
 * 单帧在传输层是允许的，但再为它 fork 一份 `fetch(data:)` → Blob → ImageBitmap
 * 只会把峰值内存翻倍。超过上限直接放弃缩略图，让落库侧按超限策略写占位符——
 * live 渲染不受影响（那份原图已经在消息里）。
 */
export const MAX_THUMBNAIL_SOURCE_BYTES = 8 * 1024 * 1024

/** `type/subtype` 形式的 MIME（大小写不敏感；可带 `; param`，按 RFC 忽略参数）。
 *  子类型取 RFC 6838 restricted-name 的安全子集：排除 `#`（会被 `data:` URI 当作
 *  fragment 起始，截断 MIME 与 base64）以及 `;`/`,`/空白/`%`，其余少见但合法的
 *  字符保留，不把实现差异挡掉。 */
const IMAGE_MIME_TOKEN = /^image\/[a-z0-9][a-z0-9!$&^_.+-]*$/i

/** 只判断「是不是图片」，不判断 agent 会不会接受——那是 agent 自己的事。
 *  同时用于 agent 图片的 ContentBlock 解析：该值会被拼进 `data:` URI，故走
 *  白名单 token 而不是宽泛的 `startsWith('image/')`（S1）。 */
export function isImageMime(mime: string): boolean {
  return IMAGE_MIME_TOKEN.test(mime.split(';', 1)[0].trim())
}

/** 图片附件的本地唯一 id（用户附件与 agent live/replay 图片共用）。 */
export function newImageId(): string {
  return `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export type ImageProcessError = 'not_image' | 'read_failed'

export class ImageAttachmentError extends Error {
  readonly code: ImageProcessError
  constructor(code: ImageProcessError) {
    super(code)
    this.code = code
  }
}

export function dataUrlToAttachment(dataUrl: string, id: string): ImageAttachment | null {
  const match = /^data:([^;,]+);base64,(.+)$/.exec(dataUrl)
  if (!match) return null
  return { id, mimeType: match[1], data: match[2] }
}

/**
 * 大图预览 `<img src>`：始终用 `data`。live 消息的 `data` 是原图（`thumb`
 * 只是索引缩略图）；hydrate 的历史行按 D3 只落缩略图，此时 `data` 即缩略图。
 */
export function imageFullSrc(image: { mimeType: string; data: string }): string {
  return `data:${image.mimeType};base64,${image.data}`
}

/**
 * 气泡缩略图 `<img src>`：优先缩略图，没有再退回原图。
 * 渲染侧一律走这里，避免在几十 px 的显示尺寸上解码整张原图。
 */
export function imageSrc(image: {
  mimeType: string
  data: string
  thumb?: ImageThumb
}): string {
  return imageFullSrc(image.thumb ?? image)
}

function drawToJpeg(source: ImageBitmap, maxDimension: number, quality: number): string | null {
  const scale = Math.min(1, maxDimension / Math.max(source.width, source.height))
  const w = Math.max(1, Math.round(source.width * scale))
  const h = Math.max(1, Math.round(source.height * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(source, 0, 0, w, h)
  return canvas.toDataURL('image/jpeg', quality)
}

/** 已解码位图 → JPEG 缩略图（落库与历史渲染共用的唯一编码口径）。 */
function thumbnailFromBitmap(bitmap: ImageBitmap): ImageThumb | null {
  const dataUrl = drawToJpeg(bitmap, THUMB_MAX_DIMENSION, THUMB_JPEG_QUALITY)
  const parsed = dataUrl ? dataUrlToAttachment(dataUrl, '') : null
  return parsed ? { data: parsed.data, mimeType: parsed.mimeType } : null
}

/**
 * 生成缩略图（仅用于落库与历史渲染）。失败返回 null——缩略图是优化，不是发送的前置条件。
 *
 * 动图（GIF）只能取首帧：canvas 没有帧的概念，历史里的动图会静止。
 */
async function makeThumbnail(file: File): Promise<ImageThumb | null> {
  let bitmap: ImageBitmap | undefined
  try {
    bitmap = await createImageBitmap(file)
    return thumbnailFromBitmap(bitmap)
  } catch {
    return null
  } finally {
    bitmap?.close()
  }
}

/**
 * 为 **agent 侧**内联图片（ACP `ContentBlock::Image`）生成落库缩略图。
 *
 * 与用户附件用同一套缩略图口径：live 气泡优先缩略图、点击预览原图，落库只存
 * 缩略图（历史气泡 240×200 的显示尺寸不值得为原图付出百倍体积）。失败/超限
 * 返回 null——缩略图是持久化优化，不是实时渲染的前置条件。
 *
 * 输入 `data` 是 base64（不含 data URI 前缀），与 `ImageBlock.data` 同形态。
 */
export async function makeThumbnailFromBase64(
  data: string,
  mimeType: string,
  signal?: AbortSignal,
): Promise<ImageThumb | null> {
  // base64 是 ASCII，字符数即字节数；先按大小闸门挡掉明显不值得解码的输入。
  if (signal?.aborted || data.length === 0 || data.length > MAX_THUMBNAIL_SOURCE_BYTES) return null
  let bitmap: ImageBitmap | undefined
  try {
    const res = await fetch(`data:${mimeType};base64,${data}`, signal ? { signal } : undefined)
    if (signal?.aborted) return null
    const blob = await res.blob()
    if (signal?.aborted) return null
    bitmap = await createImageBitmap(blob)
    // createImageBitmap 不接收 AbortSignal；超时后到手的位图直接丢弃，不再做
    // canvas 绘制/编码（5s 超时至少能取消 fetch 与耗时的缩略图编码）。
    if (signal?.aborted) return null
    return thumbnailFromBitmap(bitmap)
  } catch (err) {
    // 缩略图是可选的持久化优化；失败时保留可诊断证据（不弹 UI）。
    if (import.meta.env.DEV) {
      console.debug('[image] thumbnail generation failed', mimeType, data.length, err)
    }
    return null
  } finally {
    bitmap?.close()
  }
}

/**
 * 处理一个粘贴/拖拽的文件：原样读取 + 附带生成一份缩略图。
 * 失败抛 `ImageAttachmentError`（调用方转为内联错误提示）。
 */
export async function processImageFile(file: File): Promise<ImageAttachment> {
  if (!isImageMime(file.type)) {
    throw new ImageAttachmentError('not_image')
  }
  const id = newImageId()

  const dataUrl = await readAsDataUrl(file).catch(() => null)
  const attachment = dataUrl ? dataUrlToAttachment(dataUrl, id) : null
  if (!attachment) {
    throw new ImageAttachmentError('read_failed')
  }
  const thumb = await makeThumbnail(file)
  if (thumb) attachment.thumb = thumb
  return attachment
}

/** 从 paste/drop 事件的 DataTransfer/clipboardData 中提取图片文件。 */
export function extractImageFiles(items: DataTransferItemList | null | undefined): File[] {
  if (!items) return []
  const files: File[] = []
  for (const item of Array.from(items)) {
    if (item.kind === 'file' && isImageMime(item.type)) {
      const f = item.getAsFile()
      if (f) files.push(f)
    }
  }
  return files
}
