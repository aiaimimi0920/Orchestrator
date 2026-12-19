use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

pub fn listen(_dir: &std::path::Path) -> (String, tokio::task::JoinHandle<serde_json::Value>) {
    #[cfg(windows)]
    let (path, server) = {
        let path = format!(r"\\.\pipe\orch-app-e2e-{}", std::process::id());
        let server = tokio::net::windows::named_pipe::ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&path)
            .unwrap();
        (path, server)
    };
    #[cfg(unix)]
    let (path, server) = {
        let path = _dir.join("app.sock");
        let server = tokio::net::UnixListener::bind(&path).unwrap();
        (path.to_str().unwrap().to_owned(), server)
    };
    let reader = tokio::spawn(async move {
        #[cfg(windows)]
        let mut socket = {
            server.connect().await.unwrap();
            server
        };
        #[cfg(unix)]
        let mut socket = server.accept().await.unwrap().0;
        let mut line = String::new();
        BufReader::new((&mut socket).take(4096))
            .read_line(&mut line)
            .await
            .unwrap();
        assert!(line.ends_with('\n'));
        let mut message: serde_json::Value = serde_json::from_str(&line).unwrap();
        let id = message
            .as_object_mut()
            .unwrap()
            .remove("delivery_id")
            .unwrap();
        assert_eq!(id.as_str().unwrap().len(), 32);
        let ack = serde_json::json!({"delivery_id":id,"accepted":true});
        socket
            .write_all(format!("{ack}\n").as_bytes())
            .await
            .unwrap();
        message
    });
    (path, reader)
}
