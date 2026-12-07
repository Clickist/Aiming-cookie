"""PyInstaller entry point for the Tauri-owned desktop runtime."""

import sys


def _finalize_bundle() -> None:
    """Execute one cut's offline steps with a separate receipt for each step."""
    import contextlib
    import io
    import json
    import runpy
    import traceback
    from pathlib import Path

    scripts = Path.cwd()
    sys.path.insert(0, str(scripts))
    for request in sys.stdin:
        name, args = json.loads(request)
        if name not in {"cleaner.py", "merge_channels.py"}:
            raise ValueError("unknown finalize step")
        stdout, stderr = io.StringIO(), io.StringIO()
        code = 0
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            try:
                sys.argv = [str(scripts / name), *args]
                runpy.run_path(sys.argv[0], run_name="__main__")
            except SystemExit as exc:
                if exc.code is not None and not isinstance(exc.code, int):
                    print(exc.code, file=stderr)
                    code = 1
                else:
                    code = exc.code or 0
            except Exception:
                traceback.print_exc()
                code = 1
        print(json.dumps([code, stdout.getvalue()[-8000:], stderr.getvalue()[-8000:]]), flush=True)


def main() -> None:
    if len(sys.argv) >= 3 and sys.argv[1] == "--telemetry-child":
        if sys.argv[2] == "finalize_bundle":
            _finalize_bundle()
            return
        from webapp.backend.telemetry_capture_service import run_telemetry_child

        run_telemetry_child(sys.argv[2], sys.argv[3:])
        return

    from webapp.backend.desktop_runtime import force_utf8_stdio, main as runtime_main

    force_utf8_stdio()
    runtime_main()


if __name__ == "__main__":
    main()
