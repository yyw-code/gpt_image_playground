# Sub2API 图片接口接入说明

整理日期：2026-11-06。

本文面向通过 Sub2API 调用图片生成、参考图编辑的开发者，依据当前工作台源码和 Sub2API 上游文档整理。本次未请求线上接口，未核验本站当前部署版本、模型权限或异步功能开关。

## 1. 接口是什么

Sub2API 对外提供 OpenAI 兼容的 Images API。文生图调用 `POST /v1/images/generations`，上传参考图进行编辑调用 `POST /v1/images/edits`。需要避免长连接等待时，可在服务端支持的情况下使用异步任务接口。

| 用途 | 方法 | 路径 |
| --- | --- | --- |
| 同步文生图 | POST | `/v1/images/generations` |
| 同步参考图编辑 | POST | `/v1/images/edits` |
| 异步文生图 | POST | `/v1/images/generations/async` |
| 异步参考图编辑 | POST | `/v1/images/edits/async` |
| 查询异步结果 | GET | `/v1/images/tasks/{task_id}` |

路由及 OpenAI/Grok 分组分发依据：[Sub2API 网关源码](https://github.com/Wei-Shaw/sub2api/blob/main/backend/internal/server/routes/gateway.go)。实际可用能力取决于部署版本、分组、模型和上游账号。

项目此前联调使用的 API 基础地址为：

```text
https://northbytehub.52ym.xyz/v1
```

对应的同步生图完整地址为：

```text
https://northbytehub.52ym.xyz/v1/images/generations
```

这是已有联调记录中的地址，本次未确认其在线状态；部署地址如已调整，应以当前站点配置为准。下方请求统一使用 `https://api.example.com/v1` 占位，接入时替换为实际基础地址。

## 2. 鉴权与模型

所有生成、编辑和任务查询请求携带个人 API Key：

```http
Authorization: Bearer YOUR_SUB2API_KEY
```

使用 Sub2API 中创建的生成接口密钥。网页登录凭据与 API Key 不是同一种凭据。

当前工作台中的配置示例包含：

| 通道 | 模型示例 | 配置要求 |
| --- | --- | --- |
| GPT 图片 | `gpt-image-2.5-sunburst`、`gpt-image-2` | 使用允许目标图片模型的对应分组 Key。 |
| Grok 图片 | `grok-imagine-image`、`grok-imagine-image-2.0`、`grok-imagine-image-quality` | 使用 Grok 分组 Key。 |

这些名称来自工作台配置，并非本站当前可用模型承诺；以站点分组开放范围和实际调用结果为准。

## 3. GPT 文生图：同步接口

```http
POST /v1/images/generations
Authorization: Bearer YOUR_SUB2API_KEY
Content-Type: application/json
```

请求示例：

```json
{
  "model": "gpt-image-2.5-sunburst",
  "prompt": "一只完整入镜的白猫站在雪地树林中，自然光，写实摄影",
  "n": 1,
  "size": "1024x1024",
  "quality": "high",
  "output_format": "png"
}
```

常用字段如下。可选字段应按模型与通道能力使用，不能把工作台支持的字段直接当作所有上游的通用契约。

| 字段 | 类型 | 用途 |
| --- | --- | --- |
| `model` | string | 图片模型名称，建议显式指定。 |
| `prompt` | string | 图片内容、风格、构图等描述。 |
| `n` | integer | 请求图片数量，接入初期建议先用 `1`；批量行为依通道而定。 |
| `size` | string | 请求尺寸，如 `1024x1024` 或 `auto`；合法范围依模型而定。 |
| `quality` | string | 常见为 `auto`、`low`、`medium`、`high`；额外档位需通道支持。 |
| `output_format` | string | 请求图片编码格式：`png`、`jpeg`、`webp`。 |
| `output_compression` | number | JPEG/WebP 压缩参数；工作台不为 PNG 发送此字段。 |
| `background` | string | 如 `transparent`，需模型支持，透明输出不能使用 JPEG。 |
| `moderation` | string | 审核选项，依模型与上游支持情况使用。 |
| `response_format` | string | 兼容返回方式选项，如 `b64_json`；与图片编码格式不同。 |

### cURL 调用示例

以下为 Bash / WSL 示例；将密钥通过环境变量 `SUB2API_KEY` 传入，不要把真实密钥写进文档或提交到仓库。

```bash
curl --request POST 'https://api.example.com/v1/images/generations' \
  --header "Authorization: Bearer ${SUB2API_KEY}" \
  --header 'Content-Type: application/json' \
  --data '{
    "model": "gpt-image-2.5-sunburst",
    "prompt": "一只白猫站在雪地树林中，写实摄影",
    "n": 1,
    "size": "1024x1024",
    "quality": "high",
    "output_format": "png"
  }'
```

同步调用会等待生成完成；客户端、反向代理和 CDN 的超时都可能影响请求。

### 返回数据

工作台支持从 `data[]` 中读取 Base64 图片或图片 URL。下面是两种结构示意，不代表每次都会同时返回这些字段。

```json
{
  "data": [
    {
      "b64_json": "BASE64_IMAGE_DATA"
    }
  ]
}
```

```json
{
  "data": [
    {
      "url": "https://images.example.com/generated-image.png"
    }
  ]
}
```

`b64_json` 需要 Base64 解码后保存；文件扩展名和 MIME 应按真实图片格式确定。URL 返回需要另行下载图片，链接可能有访问或有效期限制。

## 4. GPT 参考图编辑：同步接口

使用 `POST /v1/images/edits`，当前工作台通过 `multipart/form-data` 上传图片。

| 字段 | 用途 |
| --- | --- |
| `model` | 图片模型。 |
| `prompt` | 编辑指令，如“保留猫的外形，将背景改成海边”。 |
| `image[]` | 参考图文件；多张图片重复使用该字段，数量限制依模型而定。 |
| `mask` | 可选遮罩文件，仅在通道支持遮罩编辑时使用。 |
| `size`、`quality`、`output_format` | 可选生成参数，按通道能力发送。 |

```bash
curl --request POST 'https://api.example.com/v1/images/edits' \
  --header "Authorization: Bearer ${SUB2API_KEY}" \
  --form 'model=gpt-image-2.5-sunburst' \
  --form 'prompt=保留猫的外形，将背景改成阳光下的海边' \
  --form 'image[]=@./reference.png' \
  --form 'size=1024x1024' \
  --form 'quality=high' \
  --form 'output_format=png'
```

让 cURL 或请求库自动生成带 boundary 的 `Content-Type`，不要手工只写 `multipart/form-data`。返回图片的读取方式与同步文生图相同。

## 5. 异步图片任务

异步功能需服务端开启并配置完整的 S3 兼容对象存储；未启用时可能返回 404。提交参数沿用对应同步接口，不使用流式请求。依据：[Sub2API 异步图片任务文档](https://github.com/Wei-Shaw/sub2api/blob/main/docs/ASYNC_IMAGE_TASKS.md)。

### 提交

将前面的生成或编辑地址分别换成 `/v1/images/generations/async` 或 `/v1/images/edits/async`。成功受理返回 HTTP 202，结构示意：

```json
{
  "task_id": "imgtask_EXAMPLE",
  "status": "processing"
}
```

### 查询

使用提交时的同一个 API Key，每约 3 秒查询一次：

```bash
curl 'https://api.example.com/v1/images/tasks/imgtask_EXAMPLE' \
  --header "Authorization: Bearer ${SUB2API_KEY}"
```

`processing` 表示继续等待；`completed` 时读取 `result.data[].url`；`failed` 时读取 `error.message` 并停止轮询。成功结构示意：

```json
{
  "task_id": "imgtask_EXAMPLE",
  "status": "completed",
  "result": {
    "data": [
      { "url": "https://images.example.com/generated-image.png" }
    ]
  }
}
```

当前上游异步结果转存对象存储后以 URL 返回，不能依赖它保留 `b64_json`。使用不同 Key 查询、任务不存在等情况可能返回 404。

## 6. Grok 图片接口

Grok 同样使用 `/v1/images/generations` 和 `/v1/images/edits`，但参数与 GPT 不同。以下来自当前工作台的 Grok 适配；服务端必须支持对应路由与参数。

生成请求示例：

```json
{
  "model": "grok-imagine-image-2.0",
  "prompt": "一只白猫站在雪地树林中，写实摄影",
  "n": 1,
  "resolution": "1k",
  "aspect_ratio": "1:1",
  "response_format": "b64_json"
}
```

工作台支持 `resolution: 1k / 2k`，并按模型提供 `aspect_ratio` 选项。Grok 2.0 的质量选项为 `auto / low / medium`，其他内置 Grok 模型仅提供 `auto`。不要直接套用 GPT 的像素尺寸、输出格式、透明背景、遮罩或压缩参数。

Grok 编辑在当前适配中使用 JSON，参考图放在 `images` 数组中，可用图片 Data URL：

```json
{
  "model": "grok-imagine-image-2.0",
  "prompt": "保留猫的外形，将背景改成海边",
  "n": 1,
  "resolution": "1k",
  "aspect_ratio": "1:1",
  "images": ["data:image/png;base64,BASE64_IMAGE_DATA"],
  "response_format": "b64_json"
}
```

当前工作台限制 Grok 最多 3 张参考图，不支持遮罩。图片按接口真实返回的 PNG、JPEG 或 WebP 识别，不能根据请求字段假定文件格式。

## 7. 接入注意事项

- 基础地址已带 `/v1` 时，追加 `images/generations`，避免拼成 `/v1/v1/images/generations`。
- “OpenAI 兼容”描述请求与响应协议，不证明上游使用 OpenAI 官方 API Key 账号；模型名称也不证明实际执行模型身份。
- `size`、`quality` 是请求值，不能直接当成实际输出值。项目此前联调存在请求尺寸、质量与返回不一致的记录，应分别记录请求参数、响应元数据和实际解码尺寸。
- 返回 HTTP 200 后仍应检查图片字段；异步轮询还须检查任务状态，HTTP 成功不等于图片任务完成。
- 生成超时后不要立即无限重发 POST；请求可能已经在服务端执行，重复提交可能产生多次生成和费用。异步已拿到任务 ID 时继续查询原任务。
- 浏览器直接调用还需要 API 与图片下载地址允许跨域；服务器端调用不受浏览器 CORS 限制。
- 工作台本地排队与 Sub2API 异步任务是两层机制：同步请求在前端排队，不会自动变成服务端异步任务。

## 8. 本项目对应源码与核对范围

| 文件 | 对应内容 |
| --- | --- |
| [openaiCompatibleImageApi.ts](../src/lib/openaiCompatibleImageApi.ts) | 同步生成、multipart 编辑、鉴权、响应解析与异步轮询。 |
| [apiProfiles.ts](../src/lib/apiProfiles.ts) | 内置 Sub2API 异步路径与状态映射；内部标识为 `sb2api-async`。 |
| [imageModels.ts](../src/lib/imageModels.ts) | 工作台按模型和通道选择可发送参数。 |
| [grokImage.ts](../src/lib/grokImage.ts) | Grok JSON 请求、参考图格式与输入限制。 |
| [README.md](../README.md) | 工作台配置和 Grok 接入说明。 |

本文完成源码与上游资料核对；示例未执行真实生成，本站异步开关、当前模型可用性、精确尺寸、质量兑现和跨域下载仍需实际部署环境验证。没有修改业务代码、配置或线上数据。
