package app

import (
	"context"
	"slices"
	"time"

	"github.com/zhongwater123/A-NAS/internal/videocut/db"
	"github.com/zhongwater123/A-NAS/internal/videocut/domain"
)

type nasReferences struct {
	grantID string
	assets  map[string]photoGrantedAsset
}

func hasNAS(files []domain.VenusLocalFile) bool {
	return slices.ContainsFunc(files, func(f domain.VenusLocalFile) bool { return f.NASAssetID != "" })
}

// grantNAS runs under the member lock, outside the database transaction.
// The photo service checks ownership and reopens the current file revision.
// A registration interrupted before commit is reconciled like an upload.
func (s *Store) grantNAS(ctx context.Context, owner, session, id string, files []domain.VenusLocalFile) (nasReferences, error) {
	var empty nasReferences
	if session == "" {
		return empty, domain.ErrSessionEnded
	}
	var ids []string
	for _, f := range files {
		if f.NASAssetID != "" {
			ids = append(ids, f.NASAssetID)
		}
	}
	grant, err := s.grants.Register(ctx, session, id, ids)
	if err != nil {
		return empty, domain.GrantError(err)
	}
	if grant.OwnerUserID != owner || grant.ProjectID != id || grant.ID == "" {
		return empty, domain.ErrAssetsRefused
	}
	refs := nasReferences{grantID: grant.ID, assets: make(map[string]photoGrantedAsset, len(ids))}
	for batch := range slices.Chunk(ids, maxNASLookup) {
		assets, err := s.grants.Lookup(ctx, grant.ID, batch)
		if err != nil {
			return empty, domain.GrantError(err)
		}
		for _, asset := range assets {
			if !grantAvailable(asset) || asset.NAS == nil || asset.NAS.OwnerID != owner || asset.ObjectID == "" {
				return empty, domain.ErrAssetsRefused
			}
			refs.assets[asset.AssetID] = asset
		}
	}
	for _, f := range files {
		if f.NASAssetID == "" {
			continue
		}
		source := refs.assets[f.NASAssetID].NAS
		if source == nil || source.Name != f.Name || source.Size != f.Size || source.ModifiedMS != f.ModifiedAt.UnixMilli() {
			return empty, domain.ErrAssetsRefused
		}
	}
	return refs, nil
}

func (p *venusProject) putSources(files []domain.VenusLocalFile, refs nasReferences, now time.Time) error {
	if err := p.put(files); err != nil {
		return err
	}
	if refs.grantID == "" {
		return nil
	}
	if p.row.GrantID != "" && p.row.GrantID != refs.grantID {
		return domain.ErrGrantRevoked
	}
	p.row.GrantID = refs.grantID
	for _, local := range files {
		if local.NASAssetID == "" {
			continue
		}
		a := refs.assets[local.NASAssetID]
		for i := range p.files {
			f := &p.files[i]
			if !local.Same(f.Name, f.Size, f.ModifiedAt) {
				continue
			}
			if f.AssetID != "" && (f.AssetID != a.AssetID || f.ObjectID != a.ObjectID) {
				return domain.ErrConflict
			}
			if f.AssetID == "" {
				f.AssetAdded = now
			}
			f.AssetID, f.ObjectID = a.AssetID, a.ObjectID
			f.Read, f.ReadFailed = true, false
			f.Duration, f.Width, f.Height = &a.Duration, &a.Width, &a.Height
			if a.TakenAt != nil {
				f.TakenAt = a.TakenAt.Format(time.RFC3339Nano)
			}
			break
		}
	}
	return nil
}

// NAS files are already on the device. Only a submitted selection may
// enqueue proxies and analysis. Local files still await the upload queue.
func (s *Store) startNAS(ctx context.Context, tx *db.Tx, p *venusProject) error {
	for i := range p.files {
		f := &p.files[i]
		if !f.Selected || f.ReadFailed || !domain.NASAssetID.MatchString(f.AssetID) || f.Analysis != venusAnalysisNone {
			continue
		}
		f.Analysis, f.AnalysisStarted = venusAnalysisRunning, s.now()
		if err := tx.AddVenusProxy(ctx, p.row.ID, f.AssetID, f.ObjectID, f.AnalysisStarted); err != nil {
			return err
		}
	}
	return nil
}

// Even a cached proxy or still must not outlive access to its NAS source.
func (s *Store) checkNAS(ctx context.Context, grantID, assetID, objectID string) error {
	assets, err := s.grants.Lookup(ctx, grantID, []string{assetID})
	if err != nil {
		return domain.GrantError(err)
	}
	if len(assets) != 1 || !grantAvailable(assets[0]) || assets[0].ObjectID != objectID {
		return domain.ErrNotFound
	}
	return nil
}

// Verify the selection outside the SQLite write transaction. The admission
// transaction must still see this selection, even if another tab edited it.
func selectedNAS(p *venusProject) map[string]string {
	selected := map[string]string{}
	for _, f := range p.files {
		if f.Selected && domain.NASAssetID.MatchString(f.AssetID) {
			selected[f.AssetID] = f.ObjectID
		}
	}
	return selected
}

func (s *Store) verifyNAS(ctx context.Context, grantID string, selected map[string]string) error {
	ids := make([]string, 0, len(selected))
	for id := range selected {
		ids = append(ids, id)
	}
	for batch := range slices.Chunk(ids, maxNASLookup) {
		assets, err := s.grants.Lookup(ctx, grantID, batch)
		if err != nil {
			return domain.GrantError(err)
		}
		if len(assets) != len(batch) {
			return domain.ErrAssetsRefused
		}
		for _, a := range assets {
			if !grantAvailable(a) || a.ObjectID == "" || selected[a.AssetID] != a.ObjectID {
				return domain.ErrAssetsRefused
			}
		}
	}
	return nil
}
