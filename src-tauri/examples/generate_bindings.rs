use std::fs;
use std::io::{self, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use canopy_lib::ipc_bindings::render_typescript_bindings;

fn bindings_output_path() -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    manifest_dir
        .join("..")
        .join("src")
        .join("ipc")
        .join("bindings.ts")
}

fn main() -> ExitCode {
    let check_only = std::env::args().skip(1).any(|arg| arg == "--check");
    let output_path = bindings_output_path();
    let expected = render_typescript_bindings();

    if check_only {
        match fs::read_to_string(&output_path) {
            Ok(actual) if actual == expected => ExitCode::SUCCESS,
            Ok(_) => {
                let _ = writeln!(
                    io::stderr(),
                    "Generated IPC bindings at `{}` are out of date. Run `moon run canopy:bindings`.",
                    output_path.display()
                );
                ExitCode::FAILURE
            }
            Err(error) => {
                let _ = writeln!(
                    io::stderr(),
                    "Could not read generated IPC bindings at `{}`: {error}. Run `moon run canopy:bindings`.",
                    output_path.display()
                );
                ExitCode::FAILURE
            }
        }
    } else {
        if let Some(parent) = output_path.parent()
            && let Err(error) = fs::create_dir_all(parent)
        {
            let _ = writeln!(
                io::stderr(),
                "Failed to create `{}`: {error}",
                parent.display()
            );
            return ExitCode::FAILURE;
        }
        if let Err(error) = fs::write(&output_path, expected) {
            let _ = writeln!(
                io::stderr(),
                "Failed to write `{}`: {error}",
                output_path.display()
            );
            return ExitCode::FAILURE;
        }
        ExitCode::SUCCESS
    }
}
