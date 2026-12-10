# app/ml

`yolov8n.onnx` - the YOLOv8n model from the AI_CHEATING_DETECTION project (`yolov8n.pt`), exported to ONNX (640 x 640, opset 12) so the server runs it with ONNX Runtime - no torch / ultralytics needed.

Used by `app/services/object_detection.py` for the "Object & person check (YOLO)" feature in the AI Interview and the Live Interview Guard.

Install once in the backend's Python:

    pip install -r app/ml/requirements-object-detection.txt

then restart the backend. Without the packages the feature says "not installed on the server" and everything else keeps working.
