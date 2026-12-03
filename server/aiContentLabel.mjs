/**
 * @file aiContentLabel.mjs
 * @description AI 生成合成内容「隐式标识（文件元数据）」独立实现。
 *
 * 法规依据
 * --------
 * 1. 《人工智能生成合成内容标识办法》（2025-09-01 施行）第五条：
 *    服务提供者在提供生成合成内容时，除按第八条添加显式标识外，
 *    还应当在**生成合成内容的文件元数据中添加隐式标识**，隐式标识包含
 *    生成合成内容属性信息、服务提供者名称或者编码、内容编号等制作要素信息。
 * 2. GB 45438-2025《网络安全技术 人工智能生成合成内容标识方法》附录 E：
 *    文件元数据隐式标识规定字符串为
 *    {"AIGC":{"Label":"value1","ContentProducer":"value2","ProduceID":"value3",
 *             "ReservedCode1":"value4","ContentPropagator":"value5",
 *             "PropagateID":"value6","ReservedCode2":"value7"}}
 *    - Label: "1" 属于 / "2" 可能为 / "3" 疑似为人工智能生成合成内容。
 *    - 单个文件仅保留一份元数据隐式标识（本模块据此做幂等处理）。
 *    - 要素值应主要由 GB 18030-2022 单字节可打印字符（0x21、0x23~0x5B、
 *      0x5D~0x7E）及转义字符构成 —— 因此本模块所有标识 JSON 均序列化为
 *      **纯 ASCII**（非 ASCII 字符统一转成 \uXXXX 转义），中文主体名称不会
 *      破坏该约束，也不会让 PNG tEXt 的 Latin-1 文本产生乱码。
 * 3. TC260《网络安全标准实践指南 —— 人工智能生成合成内容标识方法 图片文件》。
 *
 * 适用范围
 * --------
 * 本项目「用户上传车照 → AI 生成 3D 车模（.glb）与效果图」属于
 * 《互联网信息服务深度合成管理规定》第二十三条所列「三维重建、数字仿真
 * 等生成虚拟场景」。本模块**只负责隐式元数据标识**，显式标识（画面文字
 * 提示、角标等）由前端 aiLabel 模块负责。
 *
 * 设计约束
 * --------
 * - 零新增 npm 依赖，仅使用 Node 内置模块（node:crypto / node:buffer）。
 * - **绝不抛异常**：任何非法输入都安全降级为「原样返回 + ok:false」，
 *   保证生成链路不会因标识失败而中断。
 * - GLB 改写只动 JSON chunk，BIN chunk 及所有其它 chunk 逐字节保持不变，
 *   因此 bufferView / accessor 偏移无需重算。
 * - 不修改入参：成功时返回全新 Buffer；幂等或失败时返回入参的只读视图。
 *
 * 重要合规提示
 * ------------
 * 本模块**不写入**任何备案号 / 上线编号 / 算法备案号 / ICP 经营许可证号 /
 * 第三方模型厂商备案号 —— 主体尚未取得，虚假公示存在法律风险。
 * ContentProducer 使用已核实的统一社会信用代码（纯 ASCII）。
 */

import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

/** GLB header magic，little-endian uint32 of ASCII "glTF"。 */
const GLB_MAGIC = 0x46546c67;

/** 仅支持 glTF 2.0（GLB version 必须是 2）。 */
const GLB_VERSION = 2;

/** GLB header 长度：magic(4) + version(4) + totalLength(4)。 */
const GLB_HEADER_BYTES = 12;

/** GLB chunk header 长度：chunkLength(4) + chunkType(4)。 */
const GLB_CHUNK_HEADER_BYTES = 8;

/** JSON chunk type，little-endian uint32 of ASCII "JSON"。 */
const GLB_CHUNK_JSON = 0x4e4f534a;

/** BIN chunk type，little-endian uint32 of ASCII "BIN\0"。 */
const GLB_CHUNK_BIN = 0x004e4942;

/** JSON chunk 按 glTF 2.0 规范使用空格补齐到 4 字节对齐。 */
const JSON_PAD_BYTE = 0x20;

/** BIN chunk 按 glTF 2.0 规范使用 0x00 补齐到 4 字节对齐。 */
const BIN_PAD_BYTE = 0x00;

/** PNG 8 字节文件签名。 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** PNG tEXt chunk 的关键字（TC260 实践指南要求块标识符为 "AIGC"）。 */
const PNG_LABEL_KEYWORD = 'AIGC';

/** JPEG SOI / COM / SOS / EOI 标记。 */
const JPEG_SOI = 0xd8;
const JPEG_COM = 0xfe;
const JPEG_SOS = 0xda;
const JPEG_EOI = 0xd9;

/** 标识字符串统一以 {"AIGC": 开头，用于幂等检测。 */
const LABEL_STRING_PREFIX = '{"AIGC":';

/** 单个 JPEG COM 段最大有效载荷（段长度字段为 uint16，含 2 字节长度本身）。 */
const JPEG_MAX_COM_PAYLOAD = 0xffff - 2;

/**
 * 服务提供者与标识版本常量。
 *
 * ⚠️ 严禁在此加入任何备案号 / 上线编号 / 算法备案号 / ICP 经营许可证号。
 * serviceProvider 含中文，写入标识 JSON 时会被 \uXXXX 转义为纯 ASCII。
 *
 * @type {Readonly<{generatedByAI: boolean, serviceProvider: string,
 *                  serviceProviderCode: string, labelVersion: string,
 *                  standard: string}>}
 */
export const AI_LABEL_META = Object.freeze({
  generatedByAI: true,
  serviceProvider: '衡水玉桐进出口贸易有限公司 / INSPIRE CAR',
  serviceProviderCode: '91131125MACUQD660J',
  labelVersion: '1.0',
  standard: 'GB 45438-2025',
});

/* ------------------------------------------------------------------ *
 * 通用工具
 * ------------------------------------------------------------------ */

/**
 * 把支持的输入统一转换成 Buffer 视图（不复制、不修改原始内存）。
 *
 * @param {*} input Buffer | Uint8Array | ArrayBuffer | 其它
 * @returns {Buffer|null} 转换失败返回 null
 */
function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  return null;
}

/** 4 字节向上对齐。 */
function align4(n) {
  return (n + 3) & ~3;
}

/**
 * 选取第一个非空字符串，否则返回兜底值。
 *
 * @param {*} value 待检查值
 * @param {string} fallback 兜底值
 * @returns {string}
 */
function pickString(value, fallback) {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

/**
 * 把任意值序列化为**纯 ASCII** 的 JSON 字符串。
 *
 * 非 ASCII 字符（含中文、DEL、代理对）统一转成 \uXXXX 转义。这样：
 * 1. 满足 GB 45438-2025 附录 E 对要素值的单字节字符要求；
 * 2. PNG tEXt 的 Latin-1 文本不会出现乱码；
 * 3. GLB JSON chunk 的字节数可直接用字符串长度计算。
 * JSON.parse 后可完整还原原始 Unicode 文本。
 *
 * @param {*} value 任意可 JSON 序列化的值
 * @returns {string|null} 序列化失败（如循环引用 / BigInt）返回 null
 */
function toAsciiSafeJson(value) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    return null;
  }
  if (typeof json !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  return json.replace(/[\u007f-\uffff]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

/**
 * 生成合规的 ISO 8601 时间字符串；options 可覆盖，非法值回退到当前时间。
 *
 * @param {*} value 候选值
 * @returns {string}
 */
function resolveGeneratedAt(value) {
  if (typeof value === 'string' && value.length > 0) {
    const time = Date.parse(value);
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  return new Date().toISOString();
}

/* ------------------------------------------------------------------ *
 * 标识对象构造
 * ------------------------------------------------------------------ */

/**
 * 生成唯一内容编号（制作要素「内容编号」）。
 *
 * 格式：AIGC-{YYYYMMDDHHmmss}-{20位hex}，全部为单字节 ASCII 字符。
 *
 * @returns {string} 例如 "AIGC-20261202231500-9f3c...e1"
 */
export function makeContentId() {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14);
  return `AIGC-${stamp}-${randomBytes(10).toString('hex')}`;
}

/**
 * 构造写入 asset.extras.AIGC / 图片元数据的完整标识对象。
 *
 * 前 7 个字段严格对应 GB 45438-2025 附录 E 的 7 个要素（值全部为 ASCII）；
 * 其后是本服务自定义扩展字段（含 AI_LABEL_META 全部字段、contentId、
 * generatedAt），用于内部核验与人工排查。
 *
 * @param {object} options 可覆盖项 { contentId, generatedAt, provider }
 * @returns {{aigc: object, contentId: string}}
 */
function buildAigcObject(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const contentId = pickString(opts.contentId, makeContentId());
  const generatedAt = resolveGeneratedAt(opts.generatedAt);
  // ContentProducer 必须是名称或编码；默认用统一社会信用代码（纯 ASCII）。
  const provider = pickString(opts.provider, AI_LABEL_META.serviceProviderCode);

  const aigc = {
    // ---- GB 45438-2025 附录 E 规定要素（顺序与标准一致） ----
    Label: '1',
    ContentProducer: provider,
    ProduceID: contentId,
    ReservedCode1: '',
    ContentPropagator: '',
    PropagateID: '',
    ReservedCode2: '',
    // ---- 本服务扩展字段 ----
    generatedByAI: AI_LABEL_META.generatedByAI,
    serviceProvider: AI_LABEL_META.serviceProvider,
    serviceProviderCode: provider,
    labelVersion: AI_LABEL_META.labelVersion,
    standard: AI_LABEL_META.standard,
    contentId,
    generatedAt,
  };
  return { aigc, contentId };
}

/**
 * 按 GB 45438-2025 附录 E 生成图片文件元数据隐式标识规定字符串。
 *
 * 图片侧只写 7 个标准要素（严格符合「填入规定字符串」要求），
 * 扩展字段仅写入 GLB 的 asset.extras.AIGC。
 *
 * @param {object} aigc buildAigcObject 产出的标识对象
 * @returns {string|null} 纯 ASCII JSON 字符串
 */
function buildStandardLabelString(aigc) {
  return toAsciiSafeJson({
    AIGC: {
      Label: aigc.Label,
      ContentProducer: aigc.ContentProducer,
      ProduceID: aigc.ProduceID,
      ReservedCode1: aigc.ReservedCode1,
      ContentPropagator: aigc.ContentPropagator,
      PropagateID: aigc.PropagateID,
      ReservedCode2: aigc.ReservedCode2,
    },
  });
}

/* ------------------------------------------------------------------ *
 * GLB 解析 / 改写
 * ------------------------------------------------------------------ */

/**
 * 解析并校验 GLB 二进制结构。
 *
 * 严格校验：magic、version、header total length 与实际字节数一致、每个
 * chunk 的 length 4 字节对齐且不越界、首个 chunk 必须是 JSON。
 * 所有异常以 { error: reason } 返回，绝不抛出。
 *
 * @param {Buffer} buf 输入字节
 * @returns {{chunks: Array<{type:number,length:number,data:Buffer}>, declared:number}|{error:string}}
 */
function parseGlb(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < GLB_HEADER_BYTES + GLB_CHUNK_HEADER_BYTES) {
    return { error: 'invalid_input' };
  }
  if (buf.readUInt32LE(0) !== GLB_MAGIC) return { error: 'bad_magic' };
  if (buf.readUInt32LE(4) !== GLB_VERSION) return { error: 'unsupported_version' };

  const declared = buf.readUInt32LE(8);
  if (declared !== buf.length) {
    return { error: declared > buf.length ? 'truncated_glb' : 'length_mismatch' };
  }

  /** @type {Array<{type:number,length:number,data:Buffer}>} */
  const chunks = [];
  let offset = GLB_HEADER_BYTES;
  while (offset < buf.length) {
    if (offset + GLB_CHUNK_HEADER_BYTES > buf.length) return { error: 'chunk_out_of_bounds' };
    const length = buf.readUInt32LE(offset);
    const type = buf.readUInt32LE(offset + 4);
    if (length % 4 !== 0) return { error: 'chunk_misaligned' };
    if (offset + GLB_CHUNK_HEADER_BYTES + length > buf.length) {
      return { error: 'chunk_out_of_bounds' };
    }
    const dataStart = offset + GLB_CHUNK_HEADER_BYTES;
    chunks.push({ type, length, data: buf.subarray(dataStart, dataStart + length) });
    offset = dataStart + length;
  }

  if (chunks.length === 0) return { error: 'missing_json_chunk' };
  if (chunks[0].type !== GLB_CHUNK_JSON) return { error: 'missing_json_chunk' };
  return { chunks, declared };
}

/**
 * 解析 GLB 首个 JSON chunk 为对象。
 *
 * @param {Buffer} jsonData JSON chunk 数据（尾部可能带 0x20 填充，JSON.parse 可容忍）
 * @returns {{json: object}|{error: string}}
 */
function parseGlbJson(jsonData) {
  let json;
  try {
    json = JSON.parse(jsonData.toString('utf8'));
  } catch {
    return { error: 'json_parse_failed' };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { error: 'json_not_object' };
  }
  return { json };
}

/**
 * 读取 asset.extras.AIGC（若存在）。
 *
 * @param {object} json glTF JSON 对象
 * @returns {object|null}
 */
function getExistingAigc(json) {
  const extras = json.asset && typeof json.asset === 'object' ? json.asset.extras : null;
  if (!extras || typeof extras !== 'object' || Array.isArray(extras)) return null;
  if (!Object.prototype.hasOwnProperty.call(extras, 'AIGC')) return null;
  const value = extras.AIGC;
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * 把标识写入 asset / extras，保留原有 asset 与 extras 的其它键。
 *
 * @param {object} json 会被就地修改的 glTF JSON 对象
 * @param {object} aigc 标识对象
 * @returns {void}
 */
function setAigc(json, aigc) {
  if (!json.asset || typeof json.asset !== 'object' || Array.isArray(json.asset)) {
    json.asset = {};
  }
  const asset = json.asset;
  if (!asset.extras || typeof asset.extras !== 'object' || Array.isArray(asset.extras)) {
    asset.extras = {};
  }
  asset.extras.AIGC = aigc;
}

/* ------------------------------------------------------------------ *
 * 导出：GLB
 * ------------------------------------------------------------------ */

/**
 * 在 GLB 的 JSON chunk（asset.extras.AIGC）写入隐式标识。
 *
 * 二进制改写要点：
 * 1. 只重新序列化 JSON chunk；其余 chunk（尤其 BIN）的 data 与 length
 *    原样写回，逐字节不变 —— bufferView / accessor 偏移无需重算。
 * 2. 新 JSON 用空格 0x20 补齐到 4 字节对齐；原有 BIN chunk 的 0x00 填充
 *    随原始 data 一起保留。
 * 3. 重写被改 JSON chunk 的 chunkLength，并重算 GLB header 的 totalLength
 *    （= 12 + Σ(8 + chunkLength)），保证与输出 Buffer 长度完全一致。
 * 4. 整体使用 JSON.stringify 重新序列化，并对非 ASCII 做 \uXXXX 转义，
 *    因此新 JSON 是纯 ASCII、UTF-8 字节数 == 字符串长度。
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} input 原始 GLB 字节（不会被修改）
 * @param {{contentId?: string, generatedAt?: string, provider?: string}} [options]
 * @returns {Promise<{buffer: Buffer, ok: boolean, reason: string, contentId: string}>}
 */
export async function embedGlbLabel(input, options = {}) {
  const original = toBuffer(input);
  if (!original) {
    return { buffer: Buffer.alloc(0), ok: false, reason: 'invalid_input', contentId: '' };
  }

  try {
    const parsed = parseGlb(original);
    if (parsed.error) {
      return { buffer: original, ok: false, reason: parsed.error, contentId: '' };
    }

    const jsonChunk = parsed.chunks[0];
    const jsonResult = parseGlbJson(jsonChunk.data);
    if (jsonResult.error) {
      return { buffer: original, ok: false, reason: jsonResult.error, contentId: '' };
    }
    const json = jsonResult.json;

    // 幂等：单个文件仅保留一份元数据隐式标识（GB 45438-2025）。
    const existing = getExistingAigc(json);
    if (existing) {
      return {
        buffer: original,
        ok: true,
        reason: 'already_labeled',
        contentId: pickString(existing.ProduceID, pickString(existing.contentId, '')),
      };
    }

    const { aigc, contentId } = buildAigcObject(options);
    setAigc(json, aigc);

    const serialized = toAsciiSafeJson(json);
    if (!serialized) {
      return { buffer: original, ok: false, reason: 'json_stringify_failed', contentId: '' };
    }
    const jsonBytes = Buffer.from(serialized, 'utf8');
    const paddedLength = align4(jsonBytes.length);
    const paddedJson = Buffer.alloc(paddedLength, JSON_PAD_BYTE);
    jsonBytes.copy(paddedJson, 0);

    // 预计算总长度，确保 uint32 可表示且与最终输出一致。
    let totalLength = GLB_HEADER_BYTES;
    for (const chunk of parsed.chunks) {
      totalLength += GLB_CHUNK_HEADER_BYTES + (chunk === jsonChunk ? paddedLength : chunk.length);
    }
    if (totalLength > 0xffffffff || totalLength % 4 !== 0) {
      return { buffer: original, ok: false, reason: 'invalid_total_length', contentId: '' };
    }

    const header = Buffer.alloc(GLB_HEADER_BYTES);
    header.writeUInt32LE(GLB_MAGIC, 0);
    header.writeUInt32LE(GLB_VERSION, 4);
    header.writeUInt32LE(totalLength, 8);

    const parts = [header];
    for (const chunk of parsed.chunks) {
      const chunkHeader = Buffer.alloc(GLB_CHUNK_HEADER_BYTES);
      const length = chunk === jsonChunk ? paddedLength : chunk.length;
      chunkHeader.writeUInt32LE(length, 0);
      chunkHeader.writeUInt32LE(chunk.type, 4);
      parts.push(chunkHeader, chunk === jsonChunk ? paddedJson : chunk.data);
    }

    const output = Buffer.concat(parts);
    if (output.length !== totalLength) {
      return { buffer: original, ok: false, reason: 'internal_length_mismatch', contentId: '' };
    }
    return { buffer: output, ok: true, reason: 'labeled', contentId };
  } catch (error) {
    // 兜底：标识失败绝不能中断生成链路。
    return {
      buffer: original,
      ok: false,
      reason: `internal_error:${error instanceof Error ? error.message : String(error)}`.slice(0, 160),
      contentId: '',
    };
  }
}

/**
 * 读取 GLB 中已写入的 AIGC 隐式标识。
 *
 * 供自检、后台核验与内容溯源使用；任何非法输入返回 null，绝不抛异常。
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} input GLB 字节
 * @returns {object|null} asset.extras.AIGC 对象，或 null
 */
export function readGlbLabel(input) {
  try {
    const buf = toBuffer(input);
    if (!buf) return null;
    const parsed = parseGlb(buf);
    if (parsed.error) return null;
    const jsonResult = parseGlbJson(parsed.chunks[0].data);
    if (jsonResult.error) return null;
    const aigc = getExistingAigc(jsonResult.json);
    return aigc && Object.keys(aigc).length > 0 ? aigc : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * 图片：CRC32 / JPEG COM / PNG tEXt
 * ------------------------------------------------------------------ */

/**
 * 构造 PNG CRC-32 查表（IEEE 802.3 多项式 0xEDB88320）。
 *
 * @returns {Uint32Array} 256 项表
 */
function buildCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

const CRC_TABLE = buildCrcTable();

/**
 * 计算 PNG chunk 的 CRC-32（覆盖 type + data，不含 length 与 CRC 自身）。
 *
 * @param {Buffer} bytes type 与 data 拼接后的字节
 * @returns {number} 无符号 32 位 CRC
 */
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 构造一个完整的 PNG tEXt chunk。
 *
 * @param {string} keyword 关键字（1~79 字节，Latin-1，不含 NUL）
 * @param {string} text 纯 ASCII 文本
 * @returns {Buffer} 完整 chunk（length + type + data + CRC）
 */
function buildPngTextChunk(keyword, text) {
  const type = Buffer.from('tEXt', 'latin1');
  const data = Buffer.concat([
    Buffer.from(keyword, 'latin1'),
    Buffer.from([0x00]),
    Buffer.from(text, 'latin1'),
  ]);
  const chunk = Buffer.alloc(8 + data.length + 4);
  chunk.writeUInt32BE(data.length, 0);
  type.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([type, data])), 8 + data.length);
  return chunk;
}

/**
 * 校验 PNG 基础结构，并定位首个 chunk（IHDR）之后的可插入偏移。
 *
 * @param {Buffer} buf 输入
 * @returns {{insertAt: number}|{error: string}}
 */
function validatePng(buf) {
  if (buf.length < PNG_SIGNATURE.length + 12) return { error: 'invalid_png' };
  if (!buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return { error: 'invalid_png' };
  }
  const firstLength = buf.readUInt32BE(PNG_SIGNATURE.length);
  if (buf.toString('ascii', PNG_SIGNATURE.length + 4, PNG_SIGNATURE.length + 8) !== 'IHDR') {
    return { error: 'invalid_png' };
  }
  const insertAt = PNG_SIGNATURE.length + 12 + firstLength;
  if (insertAt > buf.length) return { error: 'invalid_png' };
  return { insertAt };
}

/**
 * 扫描 PNG chunk，检测是否已存在关键字为 "AIGC" 的 tEXt 标识。
 *
 * @param {Buffer} buf 输入
 * @returns {boolean}
 */
function pngHasAigcLabel(buf) {
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (length > buf.length - offset - 12) return false;
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'tEXt' || type === 'iTXt') {
      const data = buf.subarray(offset + 8, offset + 8 + length);
      const separator = data.indexOf(0x00);
      if (separator > 0) {
        const keyword = data.toString('latin1', 0, separator);
        if (keyword === PNG_LABEL_KEYWORD) return true;
      }
    }
    if (type === 'IEND') return false;
    offset += 12 + length;
  }
  return false;
}

/**
 * 构造 JPEG COM（注释）段：0xFF 0xFE + uint16(大端, 内容长度+2) + 文本。
 *
 * @param {string} text 纯 ASCII 文本
 * @returns {Buffer|null} 文本过长时返回 null
 */
function buildJpegComSegment(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length > JPEG_MAX_COM_PAYLOAD) return null;
  const segment = Buffer.alloc(4 + payload.length);
  segment[0] = 0xff;
  segment[1] = JPEG_COM;
  segment.writeUInt16BE(payload.length + 2, 2);
  payload.copy(segment, 4);
  return segment;
}

/**
 * 扫描 JPEG 的标记段（SOI 之后、SOS 之前），检测已有的 AIGC COM 段。
 *
 * 遇到不规范结构时安全返回 false（继续插入，不误判、不抛异常）。
 *
 * @param {Buffer} buf 输入
 * @returns {boolean}
 */
function jpegHasAigcLabel(buf) {
  let offset = 2;
  while (offset + 2 <= buf.length) {
    if (buf[offset] !== 0xff) return false;
    let marker = buf[offset + 1];
    // 跳过 0xFF 填充字节。
    while (marker === 0xff && offset + 2 < buf.length) {
      offset += 1;
      marker = buf[offset + 1];
    }
    // SOI / TEM / RSTn 等独立标记，无长度字段。
    if (marker === JPEG_SOI || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === JPEG_SOS || marker === JPEG_EOI) return false;
    if (offset + 4 > buf.length) return false;
    const segmentLength = buf.readUInt16BE(offset + 2);
    if (segmentLength < 2 || offset + 2 + segmentLength > buf.length) return false;
    if (marker === JPEG_COM) {
      const text = buf.subarray(offset + 4, offset + 2 + segmentLength).toString('utf8');
      if (text.trimStart().startsWith(LABEL_STRING_PREFIX)) return true;
    }
    offset += 2 + segmentLength;
  }
  return false;
}

/**
 * 依据 mime 与文件签名判定图片格式。
 *
 * mime 明确时以 mime 为准；mime 缺失/通用二进制时按魔数嗅探，
 * 便于服务端拿到未带 Content-Type 的 Buffer 时仍能正确打标。
 *
 * @param {Buffer} buf 输入
 * @param {string} normalizedMime 已小写、去参数的 mime
 * @returns {'jpeg'|'png'|'unsupported'}
 */
function resolveImageFormat(buf, normalizedMime) {
  const isJpegMagic = buf.length >= 2 && buf[0] === 0xff && buf[1] === JPEG_SOI;
  const isPngMagic = buf.length >= PNG_SIGNATURE.length &&
    buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);

  if (normalizedMime === 'image/jpeg' || normalizedMime === 'image/jpg') return 'jpeg';
  if (normalizedMime === 'image/png') return 'png';
  if (normalizedMime.startsWith('image/') || normalizedMime === 'application/octet-stream') {
    if (isJpegMagic) return 'jpeg';
    if (isPngMagic) return 'png';
    return 'unsupported';
  }
  // mime 为空或不认识：允许按魔数嗅探，仍无法识别则判定不支持。
  if (normalizedMime === '') {
    if (isPngMagic) return 'png';
    if (isJpegMagic) return 'jpeg';
  }
  return 'unsupported';
}

/* ------------------------------------------------------------------ *
 * 导出：图片
 * ------------------------------------------------------------------ */

/**
 * 在图片文件元数据中写入隐式标识。
 *
 * - JPEG：在 SOI（0xFFD8）之后插入一个 COM（0xFFFE）注释段，
 *   内容为 GB 45438-2025 附录 E 规定字符串；段长度 = 内容字节数 + 2。
 * - PNG：在 IHDR 之后插入一个 tEXt chunk，关键字 "AIGC"，
 *   内容为规定字符串；CRC-32 覆盖 type + data。
 * - WebP / GIF / AVIF 等：原样返回并标注 unsupported_mime（残留缺口）。
 *
 * @param {Buffer|Uint8Array|ArrayBuffer} input 原始图片字节（不会被修改）
 * @param {string} [mime='image/jpeg'] 图片 mime
 * @param {{contentId?: string, generatedAt?: string, provider?: string}} [options]
 * @returns {Promise<{buffer: Buffer, ok: boolean, reason: string,
 *                    contentId: string, mime: string}>}
 */
export async function embedImageLabel(input, mime = 'image/jpeg', options = {}) {
  const normalizedMime = String(mime || '').toLowerCase().split(';')[0].trim();
  const original = toBuffer(input);
  if (!original) {
    return {
      buffer: Buffer.alloc(0),
      ok: false,
      reason: 'invalid_input',
      contentId: '',
      mime: normalizedMime,
    };
  }

  try {
    const format = resolveImageFormat(original, normalizedMime);
    if (format === 'unsupported') {
      return {
        buffer: original,
        ok: false,
        reason: 'unsupported_mime',
        contentId: '',
        mime: normalizedMime,
      };
    }

    const alreadyLabeled = format === 'jpeg'
      ? jpegHasAigcLabel(original)
      : pngHasAigcLabel(original);
    if (alreadyLabeled) {
      return {
        buffer: original,
        ok: true,
        reason: 'already_labeled',
        contentId: '',
        mime: normalizedMime,
      };
    }

    const { aigc, contentId } = buildAigcObject(options);
    const labelString = buildStandardLabelString(aigc);
    if (!labelString) {
      return {
        buffer: original,
        ok: false,
        reason: 'label_stringify_failed',
        contentId: '',
        mime: normalizedMime,
      };
    }

    if (format === 'jpeg') {
      if (original.length < 2 || original[0] !== 0xff || original[1] !== JPEG_SOI) {
        return {
          buffer: original,
          ok: false,
          reason: 'invalid_jpeg',
          contentId: '',
          mime: normalizedMime,
        };
      }
      const segment = buildJpegComSegment(labelString);
      if (!segment) {
        return {
          buffer: original,
          ok: false,
          reason: 'label_too_large',
          contentId: '',
          mime: normalizedMime,
        };
      }
      // 插在 SOI 之后、所有其它段之前，其余字节逐字节保持不变。
      const output = Buffer.concat([
        original.subarray(0, 2),
        segment,
        original.subarray(2),
      ]);
      return { buffer: output, ok: true, reason: 'labeled', contentId, mime: normalizedMime };
    }

    // PNG
    const validation = validatePng(original);
    if (validation.error) {
      return {
        buffer: original,
        ok: false,
        reason: validation.error,
        contentId: '',
        mime: normalizedMime,
      };
    }
    const chunk = buildPngTextChunk(PNG_LABEL_KEYWORD, labelString);
    const output = Buffer.concat([
      original.subarray(0, validation.insertAt),
      chunk,
      original.subarray(validation.insertAt),
    ]);
    return { buffer: output, ok: true, reason: 'labeled', contentId, mime: normalizedMime };
  } catch (error) {
    return {
      buffer: original,
      ok: false,
      reason: `internal_error:${error instanceof Error ? error.message : String(error)}`.slice(0, 160),
      contentId: '',
      mime: normalizedMime,
    };
  }
}

/* ------------------------------------------------------------------ *
 * 导出：能力说明
 * ------------------------------------------------------------------ */

/**
 * 返回本模块支持/不支持的格式说明，供集成时写文档或后台展示。
 *
 * @returns {{module: string, version: string, legalBasis: string[],
 *            standardFields: string[], formats: object[],
 *            unsupported: object[], notes: string[]}}
 */
export function describeSupport() {
  return {
    module: 'server/aiContentLabel.mjs',
    version: AI_LABEL_META.labelVersion,
    legalBasis: [
      '《人工智能生成合成内容标识办法》第五条（2025-09-01 施行）',
      'GB 45438-2025《网络安全技术 人工智能生成合成内容标识方法》附录 E',
      'TC260《网络安全标准实践指南 —— 文件元数据隐式标识 图片文件》',
      '《互联网信息服务深度合成管理规定》第二十三条（三维重建 / 数字仿真虚拟场景）',
    ],
    standardFields: [
      'Label',
      'ContentProducer',
      'ProduceID',
      'ReservedCode1',
      'ContentPropagator',
      'PropagateID',
      'ReservedCode2',
    ],
    formats: [
      {
        format: 'GLB / glTF 2.0 二进制（3D 车模、BANG 拆解部件）',
        mime: 'model/gltf-binary',
        supported: true,
        location: 'JSON chunk 的 asset.extras.AIGC（glTF 2.0 允许任意扩展字段）',
        method: '重写 JSON chunk 并同步修正 chunkLength / header totalLength；BIN chunk 逐字节不变',
        idempotent: true,
      },
      {
        format: 'JPEG（用户上传车照压缩结果、canvas 效果图）',
        mime: 'image/jpeg',
        supported: true,
        location: 'SOI 之后的 COM（0xFFFE）注释段',
        method: '插入 0xFFFE + uint16 长度 + 规定字符串；其余段逐字节不变',
        idempotent: true,
      },
      {
        format: 'PNG',
        mime: 'image/png',
        supported: true,
        location: 'IHDR 之后的 tEXt chunk，关键字 AIGC',
        method: '插入 tEXt chunk 并正确计算 CRC-32',
        idempotent: true,
      },
    ],
    unsupported: [
      {
        format: 'WebP',
        mime: 'image/webp',
        supported: false,
        reason: '需写入 RIFF/XMP chunk 并维护 RIFF 文件大小，复杂度显著高于 JPEG/PNG；当前原样返回（unsupported_mime）',
        mitigation: '集成层若输出 WebP，请改用 JPEG 输出，或后续补充 XMP chunk 写入实现',
      },
      { format: 'GIF / AVIF / HEIC / SVG', supported: false, reason: '未实现，原样返回' },
      { format: 'MP4 / WebM / 音频', supported: false, reason: '本项目当前不产出视频/音频' },
    ],
    notes: [
      '本模块只负责隐式元数据标识；显式画面标识由前端 aiLabel 模块负责。',
      '所有函数绝不抛异常：失败时原样返回输入并置 ok:false，生成链路不会被中断。',
      '标识 JSON 统一为纯 ASCII（中文 \u5b57\u7b26转成 \\uXXXX 转义），满足附录 E 字符要求。',
      'Label 固定为 "1"（属于人工智能生成合成内容）。',
      '不写入任何备案号 / 上线编号 / 算法备案号 / ICP 经营许可证号 / 第三方厂商备案号。',
      'ContentProducer 使用统一社会信用代码；传播服务提供者相关字段暂留空（本服务未做二次传播编号）。',
      '单文件仅保留一份 AIGC 标识：检测到已存在时返回 already_labeled 且字节不变。',
      'GLB 的 asset.extras.AIGC 除 7 个标准要素外，另含 generatedByAI/serviceProvider/standard/contentId/generatedAt 等扩展字段供内部核验。',
      'JPEG 侧 TC260 实践指南建议写入 EXIF UserComment；本模块按要求使用 COM 段，属工程简化，见交付报告残留缺口。',
    ],
  };
}
