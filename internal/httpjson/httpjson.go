// Package httpjson is how A-NAS's HTTP APIs speak JSON: one error shape, one
// rule for request bodies, and a response that cannot be encoded logged
// instead of crashing the request (#192).
package httpjson

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"mime/multipart"
	"net/http"
	"reflect"
)

// Error is the body of every error answer.
type Error struct {
	Error ErrorDetail `json:"error"`
}

// ErrorDetail names the error for programs (Code) and people (Message).
type ErrorDetail struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Write answers status with value as JSON. A value that cannot be encoded is
// a programming error: it is logged and answered as 500 internal_error, since
// nothing has been sent yet. A client that went away is not an error.
func Write(w http.ResponseWriter, status int, value any) {
	body, err := json.Marshal(value)
	if err != nil {
		// The value may hold a secret, and json's errors can quote it (an
		// unsupported value, a MarshalJSON method's own error): the log names
		// the kind of value and why it failed, never what it held.
		slog.Error("JSON response could not be encoded", "status", status, "type", typeName(value), "reason", encodeFailure(err))
		status, body = http.StatusInternalServerError, []byte(`{"error":{"code":"internal_error","message":"response could not be encoded"}}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(append(body, '\n'))
}

// typeName is the Go type of value, which a log may name.
func typeName(value any) string {
	if t := reflect.TypeOf(value); t != nil {
		return t.String()
	}
	return "nil"
}

// encodeFailure says why json.Marshal failed without the error's text, which
// can quote the value.
func encodeFailure(err error) string {
	var unsupportedType *json.UnsupportedTypeError
	var unsupportedValue *json.UnsupportedValueError
	var marshaler *json.MarshalerError
	switch {
	case errors.As(err, &unsupportedType):
		return "unsupported type"
	case errors.As(err, &unsupportedValue):
		return "unsupported value"
	case errors.As(err, &marshaler):
		return "a MarshalJSON or MarshalText method failed"
	}
	return "encoding failed"
}

// WriteError answers status with the error shape.
func WriteError(w http.ResponseWriter, status int, code, message string) {
	Write(w, status, Error{Error: ErrorDetail{Code: code, Message: message}})
}

// WriteInternal logs err with the request's path and answers 500
// internal_error, which tells the client nothing more.
func WriteInternal(w http.ResponseWriter, r *http.Request, logger *slog.Logger, err error) {
	logger.ErrorContext(r.Context(), "product request failed", "path", r.URL.Path, "error", err)
	WriteError(w, http.StatusInternalServerError, "internal_error", "request could not be completed")
}

// Why a request body was refused.
var (
	ErrContentType = errors.New("Content-Type must be application/json")
	ErrTooLarge    = errors.New("request body is too large")
	ErrInvalid     = errors.New("request body is not valid")
)

// BodyError tells what reading a request body failed with, as the sender's
// doing: ErrTooLarge for a body over its limit (http.MaxBytesReader), and
// ErrInvalid for any other, such as JSON of another shape, a multipart body
// that cannot be read as parts, or one that ends inside a part. A failure to
// read the body is never the server's.
func BodyError(err error) error {
	if _, tooLarge := errors.AsType[*http.MaxBytesError](err); tooLarge {
		return fmt.Errorf("%w: %v", ErrTooLarge, err)
	}
	return fmt.Errorf("%w: %v", ErrInvalid, err)
}

// Parts reads a multipart request body part by part, as
// http.Request.MultipartReader does, and tells what reading it fails with as
// BodyError does: the errors of NextPart, and of reading a part, whoever reads
// it. So a handler that streams a part into a service needs no rule of its
// own for a body that breaks off.
type Parts struct{ reader *multipart.Reader }

// Part is a part of a multipart body whose read errors BodyError tells.
type Part struct{ *multipart.Part }

// MultipartReader returns the parts of r's body. It fails with ErrInvalid
// when the body is not multipart.
func MultipartReader(r *http.Request) (*Parts, error) {
	reader, err := r.MultipartReader()
	if err != nil {
		return nil, BodyError(err)
	}
	return &Parts{reader}, nil
}

// NextPart returns the next part, and io.EOF after the last one, also when the
// body ends at a boundary that does not mark itself the last.
func (p *Parts) NextPart() (*Part, error) {
	part, err := p.reader.NextPart()
	if errors.Is(err, io.EOF) {
		return nil, io.EOF
	}
	if err != nil {
		return nil, BodyError(err)
	}
	return &Part{part}, nil
}

func (p *Part) Read(b []byte) (int, error) {
	n, err := p.Part.Read(b)
	if err != nil && !errors.Is(err, io.EOF) {
		err = BodyError(err)
	}
	return n, err
}

// Decode reads the request body into target. The body must be declared
// application/json (parameters such as charset are allowed), hold at most
// limit bytes, name no field target lacks, and end after one JSON value. It
// fails with ErrContentType, ErrTooLarge or ErrInvalid.
func Decode(w http.ResponseWriter, r *http.Request, limit int64, target any) error {
	if mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mediaType != "application/json" {
		return ErrContentType
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	decoder.DisallowUnknownFields()
	err := decoder.Decode(target)
	if err == nil {
		if err = decoder.Decode(&json.RawMessage{}); errors.Is(err, io.EOF) {
			return nil
		}
		if err == nil {
			err = errors.New("more than one JSON value")
		}
	}
	return BodyError(err)
}

// Read decodes like Decode and answers a refused body: 413 request_too_large
// for one over the limit, otherwise 400 invalid_request. It reports whether
// target was filled.
func Read(w http.ResponseWriter, r *http.Request, limit int64, target any) bool {
	if err := Decode(w, r, limit, target); err != nil {
		WriteDecodeError(w, err, "invalid_request", "request body is invalid")
		return false
	}
	return true
}

// WriteDecodeError answers a Decode failure: 413 request_too_large for a body
// over the limit, otherwise 400 with the API's own code and message.
func WriteDecodeError(w http.ResponseWriter, err error, code, message string) {
	if errors.Is(err, ErrTooLarge) {
		WriteError(w, http.StatusRequestEntityTooLarge, "request_too_large", "the request body is too large")
		return
	}
	WriteError(w, http.StatusBadRequest, code, message)
}

// Limit is the largest JSON body most requests may send.
const Limit = 1 << 20
