package crypto

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

// DeriveEpochKey derives a deterministic 32-byte per-sender AES-GCM epoch key
// from the URL fragment secret (#k=...), room ID, epoch, and senderId using
// RFC 5869 HKDF-SHA256, matching src/mesh/e2ee.ts byte-for-byte.
func DeriveEpochKey(fragmentSecret string, roomID string, epoch uint32, senderID string) (string, error) {
	rawKey, err := base64.RawURLEncoding.DecodeString(fragmentSecret)
	if err != nil || len(rawKey) < 16 {
		return "", errors.New("invalid fragment key material")
	}
	if senderID == "" {
		senderID = "room"
	}

	// HKDF-Extract(salt, IKM)
	salt := []byte(fmt.Sprintf("meshline:room:%s", strings.ToLower(roomID)))
	extractMac := hmac.New(sha256.New, salt)
	extractMac.Write(rawKey)
	prk := extractMac.Sum(nil)

	// HKDF-Expand(PRK, info, 32) -> T(1) = HMAC-SHA256(PRK, info || 0x01)
	info := []byte(fmt.Sprintf("meshline:e2ee:aes-gcm:epoch:%d:peer:%s", epoch, senderID))
	expandMac := hmac.New(sha256.New, prk)
	expandMac.Write(info)
	expandMac.Write([]byte{0x01})
	okm := expandMac.Sum(nil)

	return hex.EncodeToString(okm), nil
}
