package storage

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
)

const adminVaultSchema = `
CREATE TABLE IF NOT EXISTS admin_vault_secret (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    password_hash TEXT NOT NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);`

func (r *TrafficRepository) ensureAdminVaultTable(ctx context.Context) error {
	if r == nil || r.db == nil {
		return errors.New("traffic repository not initialized")
	}
	_, err := r.db.ExecContext(ctx, adminVaultSchema)
	return err
}

func (r *TrafficRepository) GetAdminVaultPasswordHash(ctx context.Context) (string, error) {
	if err := r.ensureAdminVaultTable(ctx); err != nil {
		return "", err
	}
	var hash string
	err := r.db.QueryRowContext(ctx, `SELECT password_hash FROM admin_vault_secret WHERE id = 1`).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(hash), nil
}

func (r *TrafficRepository) HasAdminVaultPassword(ctx context.Context) (bool, error) {
	hash, err := r.GetAdminVaultPasswordHash(ctx)
	if err != nil {
		return false, err
	}
	return hash != "", nil
}

func (r *TrafficRepository) SetAdminVaultPasswordHash(ctx context.Context, hash string) error {
	if err := r.ensureAdminVaultTable(ctx); err != nil {
		return err
	}
	hash = strings.TrimSpace(hash)
	if hash == "" {
		return errors.New("vault password hash is required")
	}
	_, err := r.db.ExecContext(
		ctx,
		`INSERT INTO admin_vault_secret (id, password_hash, updated_at)
		 VALUES (1, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at`,
		hash,
		time.Now().UTC(),
	)
	return err
}
