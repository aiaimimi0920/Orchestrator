use std::io::{Read, Write};
use std::net::TcpListener;
use std::process::Command;

#[test]
fn rest_status_controls_process_exit_even_if_body_is_valid_json() {
    for (status, success) in [("200 OK", true), ("401 Unauthorized", false)] {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = server.local_addr().unwrap();
        let reply = std::thread::spawn(move || {
            let (mut conn, _) = server.accept().unwrap();
            let mut req = [0; 4096];
            assert!(conn.read(&mut req).unwrap() > 0);
            write!(
                conn,
                "HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
            )
            .unwrap();
        });
        let output = Command::new(env!("CARGO_BIN_EXE_orch-cli"))
            .arg("nodes")
            .env("ORCH_HUB_URL", format!("http://{addr}"))
            .env("ORCH_MCP_TOKEN", "fixture")
            .output()
            .unwrap();
        reply.join().unwrap();
        assert_eq!(output.status.success(), success);
        if !success {
            assert!(output.stdout.is_empty());
            assert!(String::from_utf8_lossy(&output.stderr).contains("401"));
        }
    }
}
