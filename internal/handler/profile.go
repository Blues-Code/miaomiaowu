package handler

import (
	"encoding/json"
	"errors"
	"net/http"

	"miaomiaowu/internal/auth"
	"miaomiaowu/internal/storage"
)

type profileResponse struct {
	Username         string `json:"username"`
	Email            string `json:"email"`
	Nickname         string `json:"nickname"`
	Avatar           string `json:"avatar_url"`
	Role             string `json:"role"`
	IsAdmin          bool   `json:"is_admin"`
	TwoFactorEnabled bool   `json:"two_factor_enabled"`
	PasskeyCount     int    `json:"passkey_count"`
	Mandatory2FA     bool   `json:"mandatory_2fa"`
	Require2FASetup  bool   `json:"require_2fa_setup"`
}

var errUnauthorized = errors.New("unauthorized")

func NewProfileHandler(repo *storage.TrafficRepository) http.Handler {
	if repo == nil {
		panic("profile handler requires repository")
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		username := auth.UsernameFromContext(r.Context())
		if username == "" {
			writeError(w, http.StatusUnauthorized, errUnauthorized)
			return
		}

		user, err := repo.GetUser(r.Context(), username)
		if err != nil {
			writeError(w, http.StatusInternalServerError, err)
			return
		}

		passkeyCount, err := repo.CountWebAuthnCredentials(r.Context(), username)
		if err != nil {
			passkeyCount = 0
		}
		mandatory2FA := isUserSubjectToMandatory2FA(user)
		requireSetup := mandatory2FA && !user.TOTPEnabled && passkeyCount == 0

		resp := profileResponse{
			Username:         user.Username,
			Email:            user.Email,
			Nickname:         user.Nickname,
			Avatar:           user.AvatarURL,
			Role:             user.Role,
			IsAdmin:          user.Role == storage.RoleAdmin,
			TwoFactorEnabled: user.TOTPEnabled,
			PasskeyCount:     passkeyCount,
			Mandatory2FA:     mandatory2FA,
			Require2FASetup:  requireSetup,
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(resp)
	})
}
