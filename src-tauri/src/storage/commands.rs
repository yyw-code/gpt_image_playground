//! 前端 db.ts（dbTauri.ts）对应的 Tauri 命令。
//! 文件 IO 和锁等待都放到阻塞线程池执行，不占用主线程和异步运行时的工作线程
use std::collections::HashMap;
use std::sync::Arc;

use tauri::http::HeaderMap;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::State;

use super::images::encode_file;
use super::{
    ConversationWrite, Doc, FileMeta, ImageStat, Kind, Result, Storage, StorageError, StorageInfo, StorageState,
    CONVERSATIONS, TASKS,
};

const SOURCES: [&str; 3] = ["upload", "generated", "mask"];

async fn run<T: Send + 'static>(
    state: State<'_, StorageState>,
    f: impl FnOnce(&Storage) -> Result<T> + Send + 'static,
) -> Result<T> {
    let storage: Arc<Storage> = state.0.clone()?;
    tauri::async_runtime::spawn_blocking(move || f(&storage))
        .await
        .map_err(|err| StorageError::new("io", format!("存储任务异常结束：{err}")))?
}

fn header(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

/// 外部导入的数据可能带有非法数值，忽略即可，不影响保存图片本身
fn number_header(headers: &HeaderMap, name: &str) -> Option<i64> {
    header(headers, name)?
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite())
        .map(|n| n.round() as i64)
}

/// 解析文件内容及元数据；导入请求通过 x-only-if-missing 要求仅补缺，返回是否实际写入。
async fn put_from_request(
    state: State<'_, StorageState>,
    request: Request<'_>,
    kind: Kind,
) -> Result<bool> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err(StorageError::new("invalid_argument", "请求体必须是二进制"));
    };
    let headers = request.headers();
    let only_if_missing = header(headers, "x-only-if-missing").as_deref() == Some("true");
    let meta = FileMeta {
        // 前端用 encodeURIComponent 编码，id 可以包含任意字符
        id: percent_encoding::percent_decode_str(&header(headers, "x-id").unwrap_or_default())
            .decode_utf8()
            .map_err(|_| StorageError::new("invalid_argument", "x-id 不是合法的 UTF-8"))?
            .into_owned(),
        mime: match headers.get("x-mime") {
            None => return Err(StorageError::new("invalid_argument", "缺少 x-mime")),
            Some(v) => v
                .to_str()
                .map_err(|_| StorageError::new("invalid_argument", "x-mime 只能包含 ASCII 字符"))?
                .to_string(),
        },
        width: number_header(headers, "x-width"),
        height: number_header(headers, "x-height"),
        source: header(headers, "x-source").filter(|s| SOURCES.contains(&s.as_str())),
        created_at: number_header(headers, "x-created-at"),
        thumbnail_version: number_header(headers, "x-thumbnail-version"),
    };
    // 请求体借用自 IPC 消息，需复制一份才能移入阻塞线程
    let bytes = bytes.clone();
    run(state, move |s| {
        if only_if_missing {
            s.write_file(kind, &meta, &bytes, true)
        } else {
            s.put_file(kind, &meta, &bytes).map(|_| true)
        }
    })
    .await
}

#[tauri::command]
pub async fn tasks_get_all(state: State<'_, StorageState>) -> Result<Response> {
    run(state, |s| s.docs_get_all(TASKS))
        .await
        .map(Response::new)
}

/// 普通调用保存任务；导入可指定只写缺失记录，返回是否写入。
#[tauri::command]
pub async fn task_put(
    state: State<'_, StorageState>,
    id: String,
    data: String,
    only_if_missing: Option<bool>,
) -> Result<bool> {
    run(state, move |s| {
        let doc = Doc { id, data };
        if only_if_missing == Some(true) {
            s.insert_task_if_missing(&doc)
        } else {
            s.doc_put(TASKS, &doc).map(|_| true)
        }
    })
    .await
}

#[tauri::command]
pub async fn task_delete(state: State<'_, StorageState>, id: String) -> Result<()> {
    run(state, move |s| s.doc_delete(TASKS, &id)).await
}

#[tauri::command]
pub async fn tasks_clear(state: State<'_, StorageState>) -> Result<()> {
    run(state, |s| s.docs_clear(TASKS)).await
}

#[tauri::command]
pub async fn tasks_commit_deletion(
    state: State<'_, StorageState>,
    deleted_ids: Vec<String>,
    tasks: Vec<Doc>,
    conversations: Vec<Doc>,
) -> Result<()> {
    run(state, move |s| {
        s.commit_task_deletion(&deleted_ids, &tasks, &conversations)
    })
    .await
}

#[tauri::command]
pub async fn conversations_get_all(state: State<'_, StorageState>) -> Result<Response> {
    run(state, |s| s.docs_get_all(CONVERSATIONS))
        .await
        .map(Response::new)
}

/// 返回指定会话的原始 JSON 文本，保证旧记录的空格及字段顺序可参与并发比对。
#[tauri::command]
pub async fn conversations_read(state: State<'_, StorageState>, ids: Vec<String>) -> Result<Vec<Doc>> {
    run(state, move |s| s.read_conversations(&ids)).await
}

/// 原子提交任务和会话变更；返回 false 表示读取后有其他写入，调用方应重读并合并。
#[tauri::command]
pub async fn conversations_commit_changes(
    state: State<'_, StorageState>,
    deleted_ids: Vec<String>,
    tasks: Vec<Doc>,
    conversations: Vec<ConversationWrite>,
) -> Result<bool> {
    run(state, move |s| s.commit_conversation_changes(&deleted_ids, &tasks, &conversations)).await
}

#[tauri::command]
pub async fn conversation_put(
    state: State<'_, StorageState>,
    id: String,
    data: String,
) -> Result<()> {
    run(state, move |s| s.doc_put(CONVERSATIONS, &Doc { id, data })).await
}

#[tauri::command]
pub async fn conversations_clear(state: State<'_, StorageState>) -> Result<()> {
    run(state, |s| s.docs_clear(CONVERSATIONS)).await
}

#[tauri::command]
pub async fn conversations_replace(
    state: State<'_, StorageState>,
    conversations: Vec<Doc>,
) -> Result<()> {
    run(state, move |s| s.replace_conversations(&conversations)).await
}

#[tauri::command]
pub async fn image_get(state: State<'_, StorageState>, id: String) -> Result<Response> {
    run(state, move |s| s.get_file(Kind::Image, &id))
        .await
        .map(|found| Response::new(encode_file(found)))
}

/// 保存原图并返回写入结果，导入时保留已有原图和元数据。
#[tauri::command]
pub async fn image_put(state: State<'_, StorageState>, request: Request<'_>) -> Result<bool> {
    put_from_request(state, request, Kind::Image).await
}

#[tauri::command]
pub async fn image_delete(state: State<'_, StorageState>, id: String) -> Result<()> {
    run(state, move |s| s.delete_image(&id)).await
}

#[tauri::command]
pub async fn images_clear(state: State<'_, StorageState>) -> Result<()> {
    run(state, |s| s.clear_images()).await
}

#[tauri::command]
pub async fn image_ids(state: State<'_, StorageState>) -> Result<Vec<String>> {
    run(state, |s| s.image_ids()).await
}

#[tauri::command]
pub async fn image_stats(state: State<'_, StorageState>) -> Result<Vec<ImageStat>> {
    run(state, |s| s.image_stats()).await
}

#[tauri::command]
pub async fn thumbnail_get(state: State<'_, StorageState>, id: String) -> Result<Response> {
    run(state, move |s| s.get_file(Kind::Thumbnail, &id))
        .await
        .map(|found| Response::new(encode_file(found)))
}

/// 保存缩略图并返回写入结果，导入时保留已有预览。
#[tauri::command]
pub async fn thumbnail_put(state: State<'_, StorageState>, request: Request<'_>) -> Result<bool> {
    put_from_request(state, request, Kind::Thumbnail).await
}

#[tauri::command]
pub async fn kv_get_all(state: State<'_, StorageState>) -> Result<HashMap<String, String>> {
    run(state, |s| s.kv_get_all()).await
}

#[tauri::command]
pub async fn kv_set(state: State<'_, StorageState>, key: String, value: String) -> Result<()> {
    run(state, move |s| s.kv_set(&key, &value)).await
}

#[tauri::command]
pub async fn kv_remove(state: State<'_, StorageState>, key: String) -> Result<()> {
    run(state, move |s| s.kv_remove(&key)).await
}

#[tauri::command]
pub async fn storage_info(state: State<'_, StorageState>) -> Result<StorageInfo> {
    run(state, |s| s.info()).await
}

/// 只打开数据目录本身，不向前端开放任意路径的打开权限
#[tauri::command]
pub async fn storage_open_dir(state: State<'_, StorageState>) -> Result<()> {
    run(state, |s| {
        tauri_plugin_opener::open_path(s.root(), None::<&str>)
            .map_err(|err| StorageError::new("io", format!("打开数据目录失败：{err}")))
    })
    .await
}
