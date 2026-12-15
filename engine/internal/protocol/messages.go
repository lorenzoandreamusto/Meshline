package protocol

import (
	"encoding/json"
	"errors"
	"strings"
)

const MaxPayloadBytes = 64 * 1024

type DataChannelFrame struct {
	Type       string          `json:"type"` // "chat" | "file-meta" | "file-chunk" | "reaction" | "active-speaker"
	ID         string          `json:"id"`
	SenderID   string          `json:"senderId"`
	SenderName string          `json:"senderName"`
	Timestamp  int64           `json:"timestamp"`
	Payload    json.RawMessage `json:"payload"`
}

type ChatPayload struct {
	Text string `json:"text"`
}

type FileMetaPayload struct {
	TransferID  string `json:"transferId"`
	FileName    string `json:"fileName"`
	MimeType    string `json:"mimeType"`
	SizeBytes   int64  `json:"sizeBytes"`
	TotalChunks int    `json:"totalChunks"`
	Sha256Hex   string `json:"sha256Hex,omitempty"`
}

type FileChunkPayload struct {
	TransferID string `json:"transferId"`
	Index      int    `json:"index"`
	DataBase64 string `json:"dataBase64"`
}

var allowedFrameTypes = map[string]bool{
	"chat":              true,
	"file-meta":         true,
	"file-chunk":        true,
	"reaction":          true,
	"active-speaker":    true,
	"topology-sync":     true,
	"stream-manifest":   true,
	"whiteboard-stroke":       true,
	"whiteboard-stroke-batch": true,
	"whiteboard-clear":        true,
	"e2ee-epoch":              true,
}

func DecodeFrame(raw []byte) (*DataChannelFrame, error) {
	if len(raw) == 0 || len(raw) > MaxPayloadBytes {
		return nil, errors.New("frame size out of bounds")
	}
	var frame DataChannelFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		return nil, err
	}
	if !allowedFrameTypes[frame.Type] {
		return nil, errors.New("unsupported frame type")
	}
	frame.SenderName = strings.TrimSpace(frame.SenderName)
	if frame.SenderID == "" {
		return nil, errors.New("missing senderId")
	}
	return &frame, nil
}

func EncodeFrame(frame DataChannelFrame) ([]byte, error) {
	if !allowedFrameTypes[frame.Type] {
		return nil, errors.New("unsupported frame type")
	}
	data, err := json.Marshal(frame)
	if err != nil {
		return nil, err
	}
	if len(data) > MaxPayloadBytes {
		return nil, errors.New("encoded frame exceeds max payload limit")
	}
	return data, nil
}
