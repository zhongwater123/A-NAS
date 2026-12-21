"""Cancellation observed during photo preparation must not start more model work."""

import base64
import io
import sys
import unittest
import weakref
from types import SimpleNamespace
from unittest import mock

from anas_ai import protocol, providers, worker

try:
    import numpy as np
    from PIL import Image
except ImportError:  # Standard-library-only runs can still test fake Worker paths.
    np = None


@unittest.skipIf(np is None, "real provider preparation needs NumPy and Pillow")
class BackgroundStagesTest(unittest.TestCase):
    def setUp(self):
        self.run = providers.RunHandle()
        self.embedder = mock.Mock(model="fixture-search")
        self.embedder.embed_query.return_value = [1.0, 0.0]
        self.data = io.BytesIO()
        Image.new("RGB", (12, 8), (23, 31, 97)).save(self.data, "JPEG")
        self.image = np.full((48, 48, 3), (11, 17, 29), dtype=np.uint8)
        self.scaled = np.full((224, 224, 3), (11, 17, 29), dtype=np.uint8)
        self.cv2 = mock.Mock()
        self.cv2.imdecode.return_value = self.image
        self.cv2.resize.return_value = self.scaled
        self.cv2.dnn.blobFromImages.return_value = np.zeros((2, 3, 112, 112), dtype=np.float32)

    def cancel_with(self, result):
        def finish(*_args, **_kwargs):
            self.run.terminate = True
            return result

        return finish

    def reply(self, op, provider, **extra):
        provider.model = "fixture-background"
        provider.run_options = lambda: self.run
        role = {protocol.OP_DETECT_FACES: "faces", protocol.OP_EMBED_ANIMALS: "animals"}.get(op)
        named = {role: worker.Detector(provider)} if role else {}
        detector = worker.Detector() if role else worker.Detector(provider)
        with (
            mock.patch.dict(sys.modules, {"cv2": self.cv2}),
            mock.patch.object(worker, "read_limited", return_value=self.data.getvalue()),
        ):
            return worker.respond({"op": op, **extra}, [19], self.embedder, None, detector, **named)

    def assert_search_still_available(self):
        result = worker.respond(
            {"op": protocol.OP_EMBED_QUERY, "text": "ordinary fixture"}, [], self.embedder, None, worker.Detector(),
        )
        self.assertEqual(result, protocol.ok(model="fixture-search", dimensions=2, vector="AACAPwAAAAA="))

    def objects(self):
        provider = object.__new__(providers.OnnxDetector)
        session = mock.Mock()
        session.run.return_value = (
            np.array([[1]]), np.array([[[0, 0, 320, 320]]]), np.array([[0.9]]),
        )
        provider._load = mock.Mock(return_value=session)
        return provider, session

    def faces(self, kind):
        provider = object.__new__(providers.FaceProvider)
        provider.kind = kind
        model = mock.Mock()
        row = [1, 2, 10, 12, 3, 4, 7, 4, 5, 6, 3, 8, 7, 8, 0.95]
        model.detect.return_value = (None, np.array([row, row]))
        embedder = mock.Mock()
        embedder.get_inputs.return_value = [SimpleNamespace(name="input")]
        embedder.feature.return_value = np.array([[3.0, 4.0]], dtype=np.float32)
        embedder.run.return_value = [np.array([[3.0, 4.0], [3.0, 4.0]], dtype=np.float32)]
        provider._load_detector = mock.Mock(return_value=model)
        provider._load_embedder = mock.Mock(return_value=embedder)
        return provider, model, embedder

    def animals(self):
        provider = object.__new__(providers.AnimalProvider)
        session = mock.Mock()
        session.get_inputs.return_value = [SimpleNamespace(name="input")]
        session.run.return_value = [np.array([[[3.0, 4.0]], [[3.0, 4.0]]], dtype=np.float32)]
        provider._load = mock.Mock(return_value=session)
        return provider, session

    def test_objects_cancelled_during_preparation_do_not_start_lazy_load(self):
        provider, _ = self.objects()
        real_preparation = providers.detector_pixels
        pixels = real_preparation(self.data.getvalue())
        with mock.patch.object(providers, "detector_pixels", side_effect=self.cancel_with(pixels)):
            self.assertIsNone(self.reply(protocol.OP_DETECT_OBJECTS, provider))
        provider._load.assert_not_called()
        self.assert_search_still_available()

    def test_objects_cancelled_during_lazy_load_do_not_start_inference(self):
        provider, session = self.objects()
        provider._load.side_effect = self.cancel_with(session)
        self.assertIsNone(self.reply(protocol.OP_DETECT_OBJECTS, provider))
        provider._load.assert_called_once_with()
        session.run.assert_not_called()

    def test_retained_cancellation_traceback_does_not_hold_session_after_release(self):
        class TemporarySession:
            def run(self, *_args):
                raise RuntimeError("fixture cancelled run")

        for load_fails in (False, True):
            with self.subTest(load_fails=load_fails):
                self.run = providers.RunHandle()
                provider = object.__new__(providers.OnnxDetector)
                provider._session = TemporarySession()
                session = weakref.ref(provider._session)

                def load(provider=provider, load_fails=load_fails):
                    self.run.terminate = True
                    if load_fails:
                        raise OSError("fixture interrupted load")
                    return provider._session

                provider._load = load
                # assertRaises clears traceback frames; retain the exception
                # directly as an ordinary caller could.
                try:
                    provider.detect(self.data.getvalue(), self.run)
                except providers.Cancelled as error:
                    retained = error
                else:
                    self.fail("expected provider cancellation")
                provider.release()
                self.assertIsNotNone(retained.__traceback__)
                self.assertIsNone(session())

    def test_face_cancelled_during_decode_do_not_load_detector(self):
        provider, _, _ = self.faces("arcface")
        self.cv2.imdecode.side_effect = self.cancel_with(self.image)
        self.assertIsNone(self.reply(protocol.OP_DETECT_FACES, provider))
        provider._load_detector.assert_not_called()

    def test_face_cancelled_during_detector_load_do_not_detect(self):
        provider, detector, _ = self.faces("arcface")
        provider._load_detector.side_effect = self.cancel_with(detector)
        self.assertIsNone(self.reply(protocol.OP_DETECT_FACES, provider))
        detector.detect.assert_not_called()

    def test_face_cancelled_during_alignment_do_not_align_again_or_load_embedder(self):
        for kind in ("arcface", "sface"):
            with self.subTest(kind=kind):
                self.run = providers.RunHandle()
                provider, _, _ = self.faces(kind)
                with mock.patch.object(providers, "align_face", side_effect=self.cancel_with(self.image)) as aligned:
                    self.assertIsNone(self.reply(protocol.OP_DETECT_FACES, provider))
                aligned.assert_called_once()
                provider._load_embedder.assert_not_called()

    def test_face_cancelled_during_embedder_load_do_not_prepare_or_infer(self):
        provider, _, embedder = self.faces("arcface")
        provider._load_embedder.side_effect = self.cancel_with(embedder)
        with mock.patch.object(providers, "align_face", return_value=self.image):
            self.assertIsNone(self.reply(protocol.OP_DETECT_FACES, provider))
        self.cv2.dnn.blobFromImages.assert_not_called()
        embedder.run.assert_not_called()

    def test_animals_cancelled_during_first_crop_do_not_prepare_again_or_load(self):
        provider, _ = self.animals()
        self.cv2.resize.side_effect = self.cancel_with(self.scaled)
        boxes = [[0.0, 0.0, 0.5, 0.5], [0.5, 0.5, 1.0, 1.0]]
        self.assertIsNone(self.reply(protocol.OP_EMBED_ANIMALS, provider, boxes=boxes))
        self.cv2.resize.assert_called_once()
        provider._load.assert_not_called()

    def test_animals_cancelled_during_lazy_load_do_not_start_inference(self):
        provider, session = self.animals()
        provider._load.side_effect = self.cancel_with(session)
        self.assertIsNone(self.reply(protocol.OP_EMBED_ANIMALS, provider, boxes=[[0, 0, 1, 1]]))
        session.run.assert_not_called()

    def test_face_cancelled_during_blob_preparation_does_not_infer(self):
        provider, _, embedder = self.faces("arcface")
        self.cv2.dnn.blobFromImages.side_effect = self.cancel_with(self.cv2.dnn.blobFromImages.return_value)
        with mock.patch.object(providers, "align_face", return_value=self.image):
            self.assertIsNone(self.reply(protocol.OP_DETECT_FACES, provider))
        provider._load_embedder.assert_called_once_with()
        embedder.run.assert_not_called()

    def test_live_requests_keep_normalized_outputs_and_warm_session(self):
        objects, session = self.objects()
        objects._session = session
        objects._load = providers.OnnxDetector._load.__get__(objects)
        for _ in range(2):
            self.assertEqual(
                self.reply(protocol.OP_DETECT_OBJECTS, objects),
                protocol.ok(model="fixture-background", boxes=[[1, 0.9, 0.0, 0.0, 0.5, 0.5]]),
            )
        self.assertIs(objects._session, session)
        self.assertEqual(session.run.call_count, 2)
        expected_vector = base64.b64encode(providers.encode_vector([0.6, 0.8])).decode()
        for kind in ("arcface", "sface"):
            with self.subTest(kind=kind):
                faces, _, _ = self.faces(kind)
                with mock.patch.object(providers, "align_face", return_value=self.image):
                    reply = self.reply(protocol.OP_DETECT_FACES, faces)
                self.assertTrue(reply["ok"])
                self.assertEqual([face["vector"] for face in reply["faces"]], [expected_vector] * 2)
        animals, _ = self.animals()
        reply = self.reply(protocol.OP_EMBED_ANIMALS, animals, boxes=[[0, 0, 0.5, 0.5], [0.5, 0.5, 1, 1]])
        self.assertEqual(reply, protocol.ok(model="fixture-background", vectors=[expected_vector] * 2))

    def test_live_invalid_inputs_keep_invalid_input_result(self):
        self.cv2.imdecode.return_value = None
        cases = (
            (protocol.OP_DETECT_FACES, self.faces("arcface")[0], {}),
            (protocol.OP_EMBED_ANIMALS, self.animals()[0], {"boxes": [[0, 0, 1, 1]]}),
        )
        for op, provider, args in cases:
            with self.subTest(op=op):
                self.assertEqual(
                    self.reply(op, provider, **args),
                    protocol.failure(protocol.CODE_INVALID_INPUT, "not an image"),
                )
