"""
Softcam C API wrapper using ctypes
Direct binding to softcam.dll without needing compiled .pyd
"""
import ctypes
import os
import numpy as np
from pathlib import Path


# Find softcam.dll
PROJECT_ROOT = Path(__file__).parent.parent.parent
DLL_PATH = PROJECT_ROOT / "resources" / "softcam" / "softcam.dll"

if not DLL_PATH.exists():
    raise FileNotFoundError(f"softcam.dll not found at {DLL_PATH}")

# Load the DLL
_dll = ctypes.CDLL(str(DLL_PATH))

# Define function signatures
# scCamera scCreateCamera(int width, int height, float framerate = 60.0f);
_dll.scCreateCamera.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_float]
_dll.scCreateCamera.restype = ctypes.c_void_p

# void scDeleteCamera(scCamera camera);
_dll.scDeleteCamera.argtypes = [ctypes.c_void_p]
_dll.scDeleteCamera.restype = None

# void scSendFrame(scCamera camera, const void* image_bits);
_dll.scSendFrame.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
_dll.scSendFrame.restype = None

# bool scWaitForConnection(scCamera camera, float timeout = 0.0f);
_dll.scWaitForConnection.argtypes = [ctypes.c_void_p, ctypes.c_float]
_dll.scWaitForConnection.restype = ctypes.c_bool

# bool scIsConnected(scCamera camera);
_dll.scIsConnected.argtypes = [ctypes.c_void_p]
_dll.scIsConnected.restype = ctypes.c_bool


class Camera:
    """Softcam virtual camera wrapper compatible with the pybind11 version"""

    def __init__(self, width: int, height: int, framerate: float = 60.0):
        """
        Create a virtual camera instance.

        Args:
            width: Image width (must be multiple of 4)
            height: Image height (must be multiple of 4)
            framerate: Target framerate (0 = variable framerate)
        """
        if width % 4 != 0 or height % 4 != 0:
            raise ValueError("Width and height must be multiples of 4")

        self._handle = _dll.scCreateCamera(width, height, framerate)
        if not self._handle:
            raise RuntimeError("Failed to create camera instance. "
                             "Only one Softcam instance can exist at a time.")

        self._width = width
        self._height = height
        self._deleted = False

    def __del__(self):
        """Auto cleanup on destruction"""
        if not self._deleted and self._handle:
            self.delete()

    def delete(self):
        """Explicitly delete the camera instance"""
        if not self._deleted and self._handle:
            _dll.scDeleteCamera(self._handle)
            self._deleted = True
            self._handle = None

    def send_frame(self, image: np.ndarray):
        """
        Send a frame to the virtual camera.

        Args:
            image: BGR image as numpy array with shape (height, width, 3) and dtype uint8
        """
        if self._deleted or not self._handle:
            raise RuntimeError("Camera instance has been deleted")

        # Validate image shape
        if image.ndim != 3 or image.shape[2] != 3:
            raise ValueError(f"Image must be 3D BGR array, got shape {image.shape}")

        if image.shape[0] != self._height or image.shape[1] != self._width:
            raise ValueError(
                f"Image size mismatch: expected {self._width}x{self._height}, "
                f"got {image.shape[1]}x{image.shape[0]}"
            )

        if image.dtype != np.uint8:
            raise ValueError(f"Image must be uint8, got {image.dtype}")

        # Ensure contiguous memory layout
        if not image.flags['C_CONTIGUOUS']:
            image = np.ascontiguousarray(image)

        # Send frame
        _dll.scSendFrame(self._handle, image.ctypes.data)

    def wait_for_connection(self, timeout: float = 0.0) -> bool:
        """
        Wait for an application to connect to the camera.

        Args:
            timeout: Timeout in seconds (0 = wait forever)

        Returns:
            True if connected, False if timeout
        """
        if self._deleted or not self._handle:
            raise RuntimeError("Camera instance has been deleted")

        return _dll.scWaitForConnection(self._handle, timeout)

    def is_connected(self) -> bool:
        """Check if any application is currently connected"""
        if self._deleted or not self._handle:
            raise RuntimeError("Camera instance has been deleted")

        return _dll.scIsConnected(self._handle)


# Alias to match pybind11 interface
camera = Camera
