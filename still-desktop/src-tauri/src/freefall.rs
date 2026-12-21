use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

const VERSION: &str = "2025-06-18";
const REQUIRED: [&str; 4] = [
    "freefall_observe",
    "freefall_run_task",
    "freefall_task_status",
    "freefall_stop",
];

async fn discover(
    input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
) -> Result<(), ()> {
    let mut lines = BufReader::new(input.take(512 * 1024)).lines();
    let mut cursor = None;
    let mut found = [false; 4];
    for id in 1..=9 {
        let request = if id == 1 {
            json!({"jsonrpc":"2.0","id":id,"method":"initialize","params":{
                "protocolVersion":VERSION,"clientInfo":{"name":"forma","version":env!("CARGO_PKG_VERSION")},"capabilities":{}
            }})
        } else {
            let params = match cursor.take() {
                Some(c) => json!({"cursor":c}),
                None => json!({}),
            };
            json!({"jsonrpc":"2.0","id":id,"method":"tools/list","params":params})
        };
        output
            .write_all(format!("{request}\n").as_bytes())
            .await
            .map_err(|_| ())?;
        output.flush().await.map_err(|_| ())?;
        let reply = loop {
            let line = lines.next_line().await.map_err(|_| ())?.ok_or(())?;
            let msg: Value = serde_json::from_str(&line).map_err(|_| ())?;
            if msg["jsonrpc"] != "2.0" {
                return Err(());
            }
            if msg.get("id").is_none()
                && msg["method"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("notifications/"))
            {
                continue;
            }
            if msg["id"] != id || msg.get("error").is_some() {
                return Err(());
            }
            break msg;
        };
        let result = &reply["result"];
        if id == 1 {
            if result["serverInfo"]["name"] != "freefall"
                || result["protocolVersion"] != VERSION
                || !result["capabilities"]["tools"].is_object()
            {
                return Err(());
            }
            output
                .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
                .await
                .map_err(|_| ())?;
            continue;
        }
        for tool in result["tools"].as_array().ok_or(())? {
            for (index, name) in REQUIRED.iter().enumerate() {
                found[index] |= tool["name"] == *name;
            }
        }
        if found.iter().all(|v| *v) {
            return Ok(());
        }
        cursor = Some(result["nextCursor"].as_str().ok_or(())?.to_owned());
    }
    Err(())
}

#[tauri::command]
pub async fn freefall_check(webview: tauri::Webview) -> Result<&'static str, String> {
    crate::security::authorize(&webview)?;
    probe().await
}

async fn probe() -> Result<&'static str, String> {
    let Some(path) = std::env::var_os("FORMA_FREEFALL_CLI")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
    else {
        return Ok("missing");
    };
    #[cfg(windows)]
    if !path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
    {
        return Ok("missing");
    }
    let mut cmd = tokio::process::Command::new(path);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let Ok(mut child) = cmd
        .arg("mcp")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return Ok("failed");
    };
    let result = tokio::time::timeout(
        Duration::from_secs(10),
        discover(child.stdout.take().unwrap(), child.stdin.take().unwrap()),
    )
    .await;
    let _ = child.kill().await;
    Ok(match result {
        Ok(Ok(())) => "compatible",
        Err(_) => "timeout",
        _ => "failed",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires a trusted Freefall CLI configured via FORMA_FREEFALL_CLI"]
    async fn real_freefall_cli() {
        assert_eq!(probe().await.unwrap(), "compatible");
    }

    #[tokio::test]
    async fn checks_identity_and_paginated_tools_without_execution() {
        let init = json!({"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"freefall"},"protocolVersion":VERSION,"capabilities":{"tools":{}}}});
        let first = json!({"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"freefall_observe"}],"nextCursor":"more"}});
        let last = json!({"jsonrpc":"2.0","id":3,"result":{"tools":REQUIRED[1..].iter().map(|name|json!({"name":name})).collect::<Vec<_>>()}});
        let fixture = format!("{init}\n{first}\n{last}\n");
        let mut sent = vec![];
        discover(fixture.as_bytes(), &mut sent).await.unwrap();
        let methods = String::from_utf8(sent)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap()["method"].clone())
            .collect::<Vec<_>>();
        assert_eq!(
            methods,
            [
                "initialize",
                "notifications/initialized",
                "tools/list",
                "tools/list"
            ]
        );
        for bad in [
            fixture.replace("freefall_stop", "other"),
            fixture.replace("freefall", "wrong"),
            fixture.replace(VERSION, "invalid"),
            fixture.replace("\"id\":3", "\"id\":7"),
        ] {
            assert!(discover(bad.as_bytes(), tokio::io::sink()).await.is_err());
        }
    }
}
