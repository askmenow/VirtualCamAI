"""
Softcam bridge service - communicates with Electron via stdin/stdout
Protocol: JSON lines
"""
import sys
import json
import base64
import numpy as np
from pathlib import Path

# Add parent directory to path for importing softcam_ctypes
sys.path.insert(0, str(Path(__file__).parent.parent.parent / "tests" / "softcam-verify"))
import softcam_ctypes as softcam


class SoftcamBridge:
    def __init__(self):
        self.camera = None
        self.width = 0
        self.height = 0

    def log(self, msg):
        """Log to stderr to keep stdout clean for JSON protocol"""
        print(f"[Softcam] {msg}", file=sys.stderr, flush=True)

    def send_response(self, **data):
        """Send JSON response to stdout"""
        print(json.dumps(data), flush=True)

    def handle_create(self, width, height, fps):
        """Create virtual camera instance"""
        try:
            if self.camera:
                self.camera.delete()

            self.camera = softcam.camera(width, height, fps)
            self.width = width
            self.height = height

            self.log(f"Camera created: {width}x{height}@{fps}fps")
            self.send_response(status="ready", width=width, height=height)
        except Exception as e:
            self.log(f"Create failed: {e}")
            self.send_response(status="error", msg=str(e))

    def handle_frame(self, data):
        """Receive and send frame to Softcam"""
        try:
            if not self.camera:
                raise RuntimeError("Camera not created")

            # Decode base64 BGR image
            img_bytes = base64.b64decode(data)
            img_array = np.frombuffer(img_bytes, dtype=np.uint8)
            img = img_array.reshape((self.height, self.width, 3))

            # Send to Softcam
            self.camera.send_frame(img)

            # Check connection status
            connected = self.camera.is_connected()
            self.send_response(status="ok", connected=connected)
        except Exception as e:
            self.log(f"Frame send failed: {e}")
            self.send_response(status="error", msg=str(e))

    def handle_destroy(self):
        """Destroy camera instance"""
        try:
            if self.camera:
                self.camera.delete()
                self.camera = None
                self.log("Camera destroyed")
            self.send_response(status="destroyed")
        except Exception as e:
            self.log(f"Destroy failed: {e}")
            self.send_response(status="error", msg=str(e))

    def run(self):
        """Main loop: read JSON commands from stdin"""
        self.log("Softcam bridge started")
        self.send_response(status="started")

        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue

                try:
                    cmd = json.loads(line)
                    action = cmd.get("cmd")

                    if action == "create":
                        self.handle_create(cmd["width"], cmd["height"], cmd.get("fps", 30))
                    elif action == "frame":
                        self.handle_frame(cmd["data"])
                    elif action == "destroy":
                        self.handle_destroy()
                    elif action == "ping":
                        self.send_response(status="pong")
                    else:
                        self.send_response(status="error", msg=f"Unknown command: {action}")

                except json.JSONDecodeError as e:
                    self.send_response(status="error", msg=f"Invalid JSON: {e}")
                except Exception as e:
                    self.log(f"Command error: {e}")
                    self.send_response(status="error", msg=str(e))

        except KeyboardInterrupt:
            self.log("Interrupted")
        finally:
            if self.camera:
                self.camera.delete()
            self.log("Softcam bridge stopped")


if __name__ == "__main__":
    bridge = SoftcamBridge()
    bridge.run()
