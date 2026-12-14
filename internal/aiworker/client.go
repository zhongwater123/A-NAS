// Package aiworker is the photo service's client for the AI Worker
// (docs/architecture/photo-ai.md). Every call dials the Worker's Unix
// socket, which systemd activates on demand, sends one request and reads one
// response. A frame is a 4-byte big-endian length followed by JSON. An image
// travels as a read-only descriptor in the request's control message, never
// as a path, so the Worker needs no access to the data volume.
package aiworker

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"os"
	"runtime"
	"time"

	"github.com/zhongwater123/A-NAS/internal/photos"
	"github.com/zhongwater123/A-NAS/internal/unixmsg"
)

// MaxFrame bounds a request or response body.
const MaxFrame = 1 << 20

// Operations the Worker serves.
const (
	OpInfo       = "info"
	OpEmbedImage = "embed_image"
	// OpEmbedQuery encodes Text as a search query; the Worker adds the
	// model's own query prompt.
	OpEmbedQuery = "embed_query"
	// OpDetectObjects finds the objects in an image. Hanging up cancels it,
	// and the Worker does not answer.
	OpDetectObjects = "detect_objects"
	// OpDetectFaces finds the faces in an image and embeds each; hanging up
	// cancels it too.
	OpDetectFaces = "detect_faces"
	// OpEmbedAnimals embeds the animals at Boxes in an image, to tell one
	// pet from another; hanging up cancels it too.
	OpEmbedAnimals = "embed_animals"
	// OpReadText reads the text in an image: Kind "text" for the whole text,
	// or "fields" with Schema, a JSON object whose empty values the model
	// fills (docs/architecture/photo-ocr.md). Hanging up cancels it too.
	OpReadText = "read_text"
	// OpDescribeFrames describes a montage card from its key frames, one
	// descriptor each (docs/architecture/photo-ai.md, 剪辑中心的分析):
	// Offsets, Groups and Duration lay them out; the prompt and schema are
	// the Worker's, named by the answer's Template. Hanging up cancels it.
	OpDescribeFrames = "describe_frames"
	// OpPhotoSignals computes the memories' signals of an image, with Faces,
	// its stored face boxes (docs/architecture/photo-memories.md#回忆信号).
	// Hanging up cancels it.
	OpPhotoSignals = "photo_signals"
	// OpDescribePhotos writes the memories' captions of 1 to
	// MaxTitlePhotos key photos, one descriptor each (their grid
	// thumbnails); the prompt is the Worker's, named by the answer's
	// Template. Hanging up cancels it.
	OpDescribePhotos = "describe_photos"
	// OpWriteTitle writes a memory's title from Facts, Photos, Names and
	// Places, with the offline experiment's checks; no descriptor. Hanging
	// up cancels it.
	OpWriteTitle = "write_title"
	// OpRelease frees memory: What is "detector" to drop the background
	// models (the detector, the face models, the animal model, the text
	// reader and the memories' signal models), or "all" for the Worker to exit after answering.
	OpRelease = "release"
)

// readTimeout bounds a reading: the first one checks and loads gigabytes of
// model, and the model then writes a few tokens a second on the NAS.
const readTimeout = 10 * time.Minute

// describeTimeout bounds a card's description: up to 20 key frames, an
// answer of up to 1,800 tokens, and up to three tries.
const describeTimeout = 15 * time.Minute

// MaxDescribeFrames is the most key frames describe_frames takes, and so
// the most descriptors the Worker receives with a request.
const MaxDescribeFrames = 20

// MaxTitlePhotos is the most key photos describe_photos and write_title take.
const MaxTitlePhotos = 5

// titleTimeout bounds describe_photos and write_title: a photo's caption
// takes about 105 s on the NAS, asked twice when it guesses, and a title two
// answers of up to 700 tokens.
const titleTimeout = 20 * time.Minute

// Error codes the Worker answers with.
const (
	// CodeInvalidInput: the Worker cannot read this input; the same input
	// would fail again.
	CodeInvalidInput = "invalid_input"
	// CodeUnavailable: the Worker runs but cannot serve, for example because
	// its model file is missing or does not match the manifest.
	CodeUnavailable = "unavailable"
	// CodeInvalidRequest: the request is malformed, such as more key frames
	// than describe_frames takes.
	CodeInvalidRequest = "invalid_request"
	// CodeInvalidResult: the model's answer did not fit the schema however
	// often the Worker asked again.
	CodeInvalidResult = "invalid_result"
)

type Request struct {
	Op   string `json:"op"`
	Text string `json:"text,omitempty"`
	What string `json:"what,omitempty"`
	// Boxes are the animals to embed, [x0, y0, x1, y1] as fractions.
	Boxes [][4]float64 `json:"boxes,omitempty"`
	// Kind is what read_text reads: "text" or "fields".
	Kind string `json:"kind,omitempty"`
	// Schema is the JSON object whose empty values read_text fills.
	Schema json.RawMessage `json:"schema,omitempty"`
	// Offsets, Groups and Duration lay out describe_frames' key frames.
	Offsets  []float64 `json:"offsets,omitempty"`
	Groups   []int     `json:"groups,omitempty"`
	Duration float64   `json:"duration,omitempty"`
	// Faces are photo_signals' face boxes, [x0, y0, x1, y1] as fractions.
	Faces [][4]float64 `json:"faces,omitempty"`
	// Facts, Photos, Names and Places are write_title's.
	Facts  json.RawMessage     `json:"facts,omitempty"`
	Photos []photos.TitlePhoto `json:"photos,omitempty"`
	Names  []string            `json:"names,omitempty"`
	Places []string            `json:"places,omitempty"`
}

type Response struct {
	OK         bool   `json:"ok"`
	Model      string `json:"model,omitempty"`
	Dimensions int    `json:"dimensions,omitempty"`
	// Detector is the object detector's model, in answer to info.
	Detector string `json:"detector,omitempty"`
	// Vector holds little-endian float32 values (base64 in JSON).
	Vector []byte `json:"vector,omitempty"`
	// Boxes are [class, score, x0, y0, x1, y1], corners as fractions.
	Boxes [][]float64 `json:"boxes,omitempty"`
	// FaceModel names the face models, in answer to info.
	FaceModel string `json:"faceModel,omitempty"`
	// Faces answer detect_faces.
	Faces []WireFace `json:"faces,omitempty"`
	// AnimalModel names the animal model, in answer to info.
	AnimalModel string `json:"animalModel,omitempty"`
	// MemoryBytes is what the Worker holds with every model it serves
	// loaded, its own start included, in answer to info.
	MemoryBytes uint64 `json:"memoryBytes,omitempty"`
	// OCRModel names the text reader, and OCRMemoryBytes is what the Worker
	// holds while it reads, in answer to info.
	OCRModel       string `json:"ocrModel,omitempty"`
	OCRMemoryBytes uint64 `json:"ocrMemoryBytes,omitempty"`
	// SignalsModel names the memories' signals, in answer to info.
	SignalsModel string `json:"signalsModel,omitempty"`
	// Signals answer photo_signals.
	Signals *photos.PixelSignals `json:"signals,omitempty"`
	// Reading answers read_text.
	Reading *WireReading `json:"reading,omitempty"`
	// Vectors answer embed_animals, one per box, each as Vector is.
	Vectors [][]byte `json:"vectors,omitempty"`
	// Template and Description answer describe_frames; Template and
	// Captions describe_photos, Template and Title write_title.
	Template    string               `json:"template,omitempty"`
	Description json.RawMessage      `json:"description,omitempty"`
	Captions    []*string            `json:"captions,omitempty"`
	Title       *photos.WrittenTitle `json:"title,omitempty"`
	Error       *WireError           `json:"error,omitempty"`
}

// WireFace is one face as detect_faces answers it: box and landmarks as
// fractions of the image, and the vector as Vector is.
type WireFace struct {
	Box       []float64 `json:"box"`
	Landmarks []float64 `json:"landmarks"`
	Score     float64   `json:"score"`
	Vector    []byte    `json:"vector"`
}

// WireReading is a reading as read_text answers it.
type WireReading struct {
	Text string `json:"text"`
	// Logprobs are [token, log probability] pairs.
	Logprobs []WireTokenProb `json:"logprobs"`
	Finish   string          `json:"finish"`
}

// WireTokenProb is a [token, log probability] pair.
type WireTokenProb struct {
	Token   string
	LogProb float64
}

func (p WireTokenProb) MarshalJSON() ([]byte, error) {
	return json.Marshal([2]any{p.Token, p.LogProb})
}

func (p *WireTokenProb) UnmarshalJSON(data []byte) error {
	var pair []json.RawMessage
	if err := json.Unmarshal(data, &pair); err != nil {
		return err
	}
	if len(pair) != 2 {
		return fmt.Errorf("a token's log probability has %d parts, want 2", len(pair))
	}
	if err := json.Unmarshal(pair[0], &p.Token); err != nil {
		return err
	}
	return json.Unmarshal(pair[1], &p.LogProb)
}

type WireError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Client implements photos.Embedder, photos.Detector, photos.FaceDetector,
// photos.AnimalEmbedder, photos.TextReader, photos.CardDescriber and
// photos.MemoryTitler.
type Client struct {
	SocketPath string
	// Timeout bounds one call, including loading the model after the Worker
	// has exited while idle; it defaults to two minutes.
	Timeout time.Duration
}

var (
	_ photos.Embedder       = Client{}
	_ photos.Detector       = Client{}
	_ photos.FaceDetector   = Client{}
	_ photos.AnimalEmbedder = Client{}
	_ photos.TextReader     = Client{}
	_ photos.CardDescriber  = Client{}
	_ photos.MemoryTitler   = Client{}
	_ photos.PhotoSignaler  = Client{}
)

func (c Client) Info(ctx context.Context) (photos.EmbedderInfo, error) {
	response, err := c.call(ctx, Request{Op: OpInfo}, nil)
	if err != nil {
		return photos.EmbedderInfo{}, err
	}
	if response.Model == "" || response.Dimensions <= 0 {
		return photos.EmbedderInfo{}, errors.New("AI worker described no model")
	}
	return photos.EmbedderInfo{Model: response.Model, Dimensions: response.Dimensions, Detector: response.Detector,
		Faces: response.FaceModel, Animals: response.AnimalModel, MemoryBytes: response.MemoryBytes,
		OCR: response.OCRModel, OCRMemoryBytes: response.OCRMemoryBytes, Signals: response.SignalsModel}, nil
}

// PhotoSignals computes the memories' signals of an upright image whose
// stored face boxes are faces.
func (c Client) PhotoSignals(ctx context.Context, image *os.File, faces [][4]float32) (string, photos.PixelSignals, error) {
	request := Request{Op: OpPhotoSignals, Faces: make([][4]float64, len(faces))}
	for i, box := range faces {
		for j, value := range box {
			request.Faces[i][j] = float64(value)
		}
	}
	response, err := c.call(ctx, request, image)
	if err != nil {
		return "", photos.PixelSignals{}, err
	}
	if response.Model == "" || response.Signals == nil || !response.Signals.Valid(len(faces)) {
		return "", photos.PixelSignals{}, errors.New("AI worker returned malformed memory signals")
	}
	return response.Model, *response.Signals, nil
}

// ReadText reads an upright image's whole text, or with schema, its fields.
func (c Client) ReadText(ctx context.Context, image *os.File, schema json.RawMessage) (string, photos.Reading, error) {
	request := Request{Op: OpReadText, Kind: "text"}
	if schema != nil {
		request.Kind, request.Schema = "fields", schema
	}
	c.Timeout = max(c.Timeout, readTimeout)
	response, err := c.call(ctx, request, image)
	if err != nil {
		return "", photos.Reading{}, err
	}
	if response.Model == "" || response.Reading == nil {
		return "", photos.Reading{}, errors.New("AI worker returned no reading")
	}
	tokens := make([]photos.TokenProb, len(response.Reading.Logprobs))
	for i, token := range response.Reading.Logprobs {
		tokens[i] = photos.TokenProb{Token: token.Token, LogProb: token.LogProb}
	}
	return response.Model, photos.Reading{Text: response.Reading.Text, Tokens: tokens, Finish: response.Reading.Finish}, nil
}

// DescribeFrames describes a montage card from its key frames, in order.
// The Worker checks the layout and refuses more than MaxDescribeFrames
// frames (CodeInvalidRequest).
func (c Client) DescribeFrames(ctx context.Context, frames []*os.File, card photos.CardLayout) (string, string, json.RawMessage, error) {
	c.Timeout = max(c.Timeout, describeTimeout)
	request := Request{Op: OpDescribeFrames, Offsets: card.Offsets, Groups: card.Groups, Duration: card.Duration}
	response, err := c.callFiles(ctx, request, frames)
	if err != nil {
		return "", "", nil, err
	}
	if response.Model == "" || response.Template == "" || len(response.Description) == 0 {
		return "", "", nil, errors.New("AI worker returned no description")
	}
	return response.Model, response.Template, response.Description, nil
}

// DescribePhotos writes the memories' captions of key photos, in order.
// The Worker refuses more than MaxTitlePhotos (CodeInvalidRequest).
func (c Client) DescribePhotos(ctx context.Context, images []*os.File) (string, string, []*string, error) {
	c.Timeout = max(c.Timeout, titleTimeout)
	response, err := c.callFiles(ctx, Request{Op: OpDescribePhotos}, images)
	if err != nil {
		return "", "", nil, err
	}
	if response.Model == "" || response.Template == "" || len(response.Captions) != len(images) {
		return "", "", nil, errors.New("AI worker returned no captions")
	}
	return response.Model, response.Template, response.Captions, nil
}

// WriteTitle writes a memory's title from request.
func (c Client) WriteTitle(ctx context.Context, request photos.TitleRequest) (string, string, photos.WrittenTitle, error) {
	c.Timeout = max(c.Timeout, titleTimeout)
	response, err := c.call(ctx, Request{Op: OpWriteTitle, Facts: request.Facts, Photos: request.Photos,
		Names: request.Names, Places: request.Places}, nil)
	if err != nil {
		return "", "", photos.WrittenTitle{}, err
	}
	if response.Model == "" || response.Template == "" || response.Title == nil {
		return "", "", photos.WrittenTitle{}, errors.New("AI worker returned no title")
	}
	return response.Model, response.Template, *response.Title, nil
}

func (c Client) EmbedImage(ctx context.Context, image *os.File) ([]float32, error) {
	response, err := c.call(ctx, Request{Op: OpEmbedImage}, image)
	if err != nil {
		return nil, err
	}
	return vectorOf(response)
}

func (c Client) EmbedQuery(ctx context.Context, text string) ([]float32, error) {
	response, err := c.call(ctx, Request{Op: OpEmbedQuery, Text: text}, nil)
	if err != nil {
		return nil, err
	}
	return vectorOf(response)
}

func (c Client) DetectObjects(ctx context.Context, image *os.File) (string, []photos.Box, error) {
	response, err := c.call(ctx, Request{Op: OpDetectObjects}, image)
	if err != nil {
		return "", nil, err
	}
	if response.Model == "" {
		return "", nil, errors.New("AI worker named no detector")
	}
	boxes := make([]photos.Box, 0, len(response.Boxes))
	for _, box := range response.Boxes {
		if len(box) != 6 || box[0] != math.Trunc(box[0]) {
			return "", nil, errors.New("AI worker returned a malformed box")
		}
		boxes = append(boxes, photos.Box{Class: int(box[0]), Score: float32(box[1]),
			X0: float32(box[2]), Y0: float32(box[3]), X1: float32(box[4]), Y1: float32(box[5])})
	}
	return response.Model, boxes, nil
}

func (c Client) DetectFaces(ctx context.Context, image *os.File) (string, []photos.Face, error) {
	response, err := c.call(ctx, Request{Op: OpDetectFaces}, image)
	if err != nil {
		return "", nil, err
	}
	if response.Model == "" {
		return "", nil, errors.New("AI worker named no face models")
	}
	faces := make([]photos.Face, 0, len(response.Faces))
	for _, wire := range response.Faces {
		if len(wire.Box) != 4 || len(wire.Landmarks) != 10 {
			return "", nil, errors.New("AI worker returned a malformed face")
		}
		vector, err := vectorOf(Response{Vector: wire.Vector})
		if err != nil {
			return "", nil, err
		}
		face := photos.Face{Score: float32(wire.Score), Vector: vector}
		for i, value := range wire.Box {
			face.Box[i] = float32(value)
		}
		for i, value := range wire.Landmarks {
			face.Landmarks[i] = float32(value)
		}
		faces = append(faces, face)
	}
	return response.Model, faces, nil
}

func (c Client) EmbedAnimals(ctx context.Context, image *os.File, boxes [][4]float32) (string, [][]float32, error) {
	request := Request{Op: OpEmbedAnimals, Boxes: make([][4]float64, len(boxes))}
	for i, box := range boxes {
		for j, value := range box {
			request.Boxes[i][j] = float64(value)
		}
	}
	response, err := c.call(ctx, request, image)
	if err != nil {
		return "", nil, err
	}
	if response.Model == "" {
		return "", nil, errors.New("AI worker named no animal model")
	}
	if len(response.Vectors) != len(boxes) {
		return "", nil, errors.New("AI worker returned a vector per box it was not sent")
	}
	vectors := make([][]float32, len(response.Vectors))
	for i, encoded := range response.Vectors {
		if vectors[i], err = vectorOf(Response{Vector: encoded}); err != nil {
			return "", nil, err
		}
	}
	return response.Model, vectors, nil
}

func (c Client) Release(ctx context.Context, all bool) error {
	what := "detector"
	if all {
		what = "all"
	}
	_, err := c.call(ctx, Request{Op: OpRelease, What: what}, nil)
	return err
}

func vectorOf(response Response) ([]float32, error) {
	if len(response.Vector)%4 != 0 {
		return nil, errors.New("AI worker returned a malformed vector")
	}
	vector := make([]float32, len(response.Vector)/4)
	for i := range vector {
		vector[i] = math.Float32frombits(binary.LittleEndian.Uint32(response.Vector[4*i:]))
	}
	return vector, nil
}

// call sends one request. Only failing to reach the Worker is
// photos.ErrAIUnavailable, which leaves the work waiting for free; a Worker
// that fails after receiving an input spends the job's attempt, so an input
// that keeps killing it cannot be retried forever. Cancelling ctx hangs up,
// which stops a detection; the error then wraps context.Canceled.
func (c Client) call(ctx context.Context, request Request, file *os.File) (Response, error) {
	if file == nil {
		return c.callFiles(ctx, request, nil)
	}
	return c.callFiles(ctx, request, []*os.File{file})
}

// callFiles is call with any number of descriptors, sent in order.
func (c Client) callFiles(ctx context.Context, request Request, files []*os.File) (Response, error) {
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = 2 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", c.SocketPath)
	if err != nil {
		return Response{}, fmt.Errorf("%w: %v", photos.ErrAIUnavailable, err)
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	unixConn := conn.(*net.UnixConn)
	err = unixmsg.WriteFiles(unixConn, request, files, MaxFrame)
	runtime.KeepAlive(files)
	if err != nil {
		return Response{}, fmt.Errorf("send to AI worker: %w", err)
	}
	var response Response
	received, err := unixmsg.Read(unixConn, &response, MaxFrame)
	unixmsg.CloseFile(received)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return Response{}, fmt.Errorf("%w: %v", ctxErr, err)
		}
		return Response{}, fmt.Errorf("read from AI worker: %w", err)
	}
	if !response.OK {
		if response.Error == nil {
			return Response{}, errors.New("AI worker failed without a reason")
		}
		switch response.Error.Code {
		case CodeInvalidInput, CodeInvalidRequest:
			return Response{}, fmt.Errorf("%w: %s", photos.ErrAIRejected, response.Error.Message)
		case CodeInvalidResult:
			return Response{}, fmt.Errorf("%w: %s", photos.ErrAIInvalidResult, response.Error.Message)
		case CodeUnavailable:
			return Response{}, fmt.Errorf("%w: %s", photos.ErrAIUnavailable, response.Error.Message)
		default:
			return Response{}, fmt.Errorf("AI worker failed: %s: %s", response.Error.Code, response.Error.Message)
		}
	}
	return response, nil
}
