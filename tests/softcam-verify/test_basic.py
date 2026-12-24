"""
Softcam verification test - bouncing ball demo
Adapted from the official sender.cpp example
"""
import cv2
import numpy as np
import time
import softcam_ctypes as softcam


class BouncingBall:
    """Simple bouncing ball animation for testing"""

    def __init__(self, width: int, height: int):
        self.width = width
        self.height = height
        self.t = 0.0
        self.dt = 1.0 / 60.0

        # Ball position and velocity
        self.x = width // 2
        self.y = height // 2
        self.vx = 150
        self.vy = 0
        self.radius = 30
        self.gravity = 400

    def update(self, dt: float):
        """Update ball physics"""
        self.t += dt

        # Apply gravity
        self.vy += self.gravity * dt

        # Update position
        self.x += self.vx * dt
        self.y += self.vy * dt

        # Bounce off walls
        if self.x - self.radius < 0:
            self.x = self.radius
            self.vx = abs(self.vx)
        elif self.x + self.radius > self.width:
            self.x = self.width - self.radius
            self.vx = -abs(self.vx)

        # Bounce off floor/ceiling
        if self.y - self.radius < 0:
            self.y = self.radius
            self.vy = abs(self.vy) * 0.8  # Energy loss
        elif self.y + self.radius > self.height:
            self.y = self.height - self.radius
            self.vy = -abs(self.vy) * 0.8

    def draw(self, frame: np.ndarray):
        """Draw ball on frame"""
        # Draw ball with gradient
        center = (int(self.x), int(self.y))

        # Ball color (BGR): cyan
        color = (255, 255, 0)
        cv2.circle(frame, center, self.radius, color, -1, lineType=cv2.LINE_AA)

        # Highlight
        highlight = (int(self.x - self.radius//3), int(self.y - self.radius//3))
        cv2.circle(frame, highlight, self.radius//3, (255, 255, 255), -1, lineType=cv2.LINE_AA)


def main():
    WIDTH = 640
    HEIGHT = 480
    FPS = 60

    print("=" * 60)
    print("Softcam Verification Test")
    print("=" * 60)
    print(f"Resolution: {WIDTH}x{HEIGHT} @ {FPS}fps")
    print(f"Format: BGR uint8")
    print()

    # Create virtual camera
    print("[1/4] Creating virtual camera instance...")
    try:
        cam = softcam.camera(WIDTH, HEIGHT, FPS)
        print("✓ Camera created successfully")
    except RuntimeError as e:
        print(f"✗ Failed to create camera: {e}")
        print()
        print("Possible causes:")
        print("  1. Softcam DLL is not registered")
        print("  2. Another Softcam instance is already running")
        print("  3. DLL architecture mismatch (x64 vs x86)")
        return 1

    print()
    print("[2/4] Waiting for application to connect...")
    print("      Open a camera app (Windows Camera, Chrome, etc.) and")
    print("      select 'DirectShow Softcam' as the video source.")
    print()
    print("      Waiting for 10 seconds...")

    # Wait for connection with timeout
    connected = cam.wait_for_connection(timeout=10.0)

    if connected:
        print("✓ Application connected!")
    else:
        print("⚠ No application connected (timeout)")
        print("  Continuing anyway - frames will be sent to buffer")

    print()
    print("[3/4] Sending frames...")
    print("      Press Ctrl+C to stop")
    print()

    # Create animation
    ball = BouncingBall(WIDTH, HEIGHT)
    frame = np.zeros((HEIGHT, WIDTH, 3), dtype=np.uint8)
    frame_count = 0
    start_time = time.time()

    try:
        while frame_count < 600:  # Run for ~10 seconds
            # Clear frame (dark blue background)
            frame[:] = (40, 20, 10)

            # Update and draw ball
            ball.update(ball.dt)
            ball.draw(frame)

            # Add frame counter
            text = f"Frame: {frame_count}"
            cv2.putText(frame, text, (10, 30), cv2.FONT_HERSHEY_SIMPLEX,
                       0.7, (255, 255, 255), 2, lineType=cv2.LINE_AA)

            # Send frame
            cam.send_frame(frame)

            frame_count += 1

            # Progress indicator
            if frame_count % 60 == 0:
                elapsed = time.time() - start_time
                fps_actual = frame_count / elapsed if elapsed > 0 else 0
                print(f"  Sent {frame_count} frames ({fps_actual:.1f} fps)")

        print()
        print("✓ All frames sent successfully")

    except KeyboardInterrupt:
        print()
        print("⚠ Interrupted by user")
    except Exception as e:
        print()
        print(f"✗ Error during frame sending: {e}")
        return 1

    print()
    print("[4/4] Cleaning up...")
    cam.delete()
    print("✓ Camera deleted")

    print()
    print("=" * 60)
    print("Verification completed successfully!")
    print("=" * 60)

    return 0


if __name__ == '__main__':
    exit(main())
