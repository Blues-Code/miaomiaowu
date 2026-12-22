package storage

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

type ProviderPresetGroup struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	Providers []string  `json:"providers"`
	SortOrder int       `json:"sort_order"`
	UpdatedAt time.Time `json:"updated_at"`
}

const providerGroupsSchema = `
CREATE TABLE IF NOT EXISTS provider_preset_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    providers_json TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);`

func (r *TrafficRepository) ensureProviderGroupsTable(ctx context.Context) error {
	if r == nil || r.db == nil {
		return errors.New("traffic repository not initialized")
	}
	_, err := r.db.ExecContext(ctx, providerGroupsSchema)
	return err
}

func sanitizeProviders(raw []string) []string {
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, p := range raw {
		v := strings.TrimSpace(p)
		if v == "" {
			continue
		}
		if _, ok := seen[v]; ok {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

func (r *TrafficRepository) ListProviderPresetGroups(ctx context.Context) ([]ProviderPresetGroup, error) {
	if err := r.ensureProviderGroupsTable(ctx); err != nil {
		return nil, err
	}
	rows, err := r.db.QueryContext(ctx, `
		SELECT id, name, providers_json, sort_order, updated_at
		FROM provider_preset_groups
		ORDER BY sort_order ASC, updated_at ASC, id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	groups := make([]ProviderPresetGroup, 0)
	for rows.Next() {
		var g ProviderPresetGroup
		var rawJSON string
		if err := rows.Scan(&g.ID, &g.Name, &rawJSON, &g.SortOrder, &g.UpdatedAt); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(rawJSON), &g.Providers)
		g.Providers = sanitizeProviders(g.Providers)
		groups = append(groups, g)
	}
	return groups, rows.Err()
}

func (r *TrafficRepository) UpsertProviderPresetGroup(ctx context.Context, g ProviderPresetGroup) (ProviderPresetGroup, error) {
	if err := r.ensureProviderGroupsTable(ctx); err != nil {
		return ProviderPresetGroup{}, err
	}
	g.ID = strings.TrimSpace(g.ID)
	g.Name = strings.TrimSpace(g.Name)
	g.Providers = sanitizeProviders(g.Providers)
	if g.ID == "" {
		return ProviderPresetGroup{}, errors.New("group id is required")
	}
	if g.Name == "" {
		return ProviderPresetGroup{}, errors.New("group name is required")
	}
	if len(g.Providers) == 0 {
		return ProviderPresetGroup{}, errors.New("at least one provider is required")
	}
	b, err := json.Marshal(g.Providers)
	if err != nil {
		return ProviderPresetGroup{}, err
	}
	g.UpdatedAt = time.Now().UTC()
	_, err = r.db.ExecContext(ctx, `
		INSERT INTO provider_preset_groups (id, name, providers_json, sort_order, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name,
			providers_json = excluded.providers_json,
			sort_order = excluded.sort_order,
			updated_at = excluded.updated_at
	`, g.ID, g.Name, string(b), g.SortOrder, g.UpdatedAt)
	if err != nil {
		return ProviderPresetGroup{}, err
	}
	return g, nil
}

func (r *TrafficRepository) DeleteProviderPresetGroup(ctx context.Context, id string) error {
	if err := r.ensureProviderGroupsTable(ctx); err != nil {
		return err
	}
	id = strings.TrimSpace(id)
	if id == "" {
		return errors.New("group id is required")
	}
	_, err := r.db.ExecContext(ctx, `DELETE FROM provider_preset_groups WHERE id = ?`, id)
	return err
}
