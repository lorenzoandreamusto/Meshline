package crypto

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
)

// DeriveEpochKey derives a deterministic 32-byte epoch key from the URL fragment
// secret (#k=...) and room ID using HMAC-SHA256. The raw fragment secret never
// leaves the browser or crosses the Cloudflare Durable Object.
func DeriveEpochKey(fragmentSecret string, roomID string, epoch uint32) (string, error) {
	rawKey, err := base64.RawURLEncoding.DecodeString(fragmentSecret)
	if err != nil || len(rawKey) < 16 {
		return "", errors.New("invalid fragment key material")
	}
	mac := hmac.New(sha256.New, rawKey)
	mac.Write([]byte(fmt.Sprintf("meshline:e2ee:v1:%s:%d", roomID, epoch)))
	sum := mac.Sum(nil)
	return hex.EncodeToString(sum), nil
}
