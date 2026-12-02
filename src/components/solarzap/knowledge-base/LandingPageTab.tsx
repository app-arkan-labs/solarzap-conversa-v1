import { useRef, useState } from 'react';
import { FloatingSave } from '@/components/ui/floating-save';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { supabase } from '@/lib/supabase';

const photos = {
  hero: 'Capa',
  project1: 'Projeto do primeiro depoimento',
  project2: 'Projeto do segundo depoimento',
  budget: 'Orçamento',
  installation: 'Instalação',
  savings: 'Economia',
  about: 'Sobre a empresa',
} as const;
const metrics = [
  ['years', 'Anos de mercado', 200, 1],
  ['projects', 'Projetos realizados', 10_000_000, 1],
  ['rating', 'Nota no Google', 5, 0.1],
  ['reviewCount', 'Avaliações no Google', 10_000_000, 1],
] as const;
const extensions: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
};

type Photo = keyof typeof photos;
type Draft = {
  slug: string;
  years: string;
  projects: string;
  rating: string;
  reviewCount: string;
  photos: Record<Photo, string>;
  banks: { name: string; logo: string }[];
  testimonials: string[];
};
type LandingState = {
  name: string;
  draft: Draft;
  images: Draft;
  testimonials: { id: string; name: string; text: string }[];
  url: string | null;
};

async function invoke<T>(orgId: string, action: string, draft?: Draft): Promise<T> {
  const { data, error } = await supabase.functions.invoke<T>('tenant-landing', { body: { orgId, action, draft } });
  if (error) {
    const payload = await error.context?.json?.().catch(() => null);
    throw new Error(payload?.error || 'Não foi possível concluir a solicitação.');
  }
  return data as T;
}

export function LandingPageTab({ orgId }: { orgId: string }) {
  const query = useQuery({
    queryKey: ['tenant-landing', orgId],
    queryFn: () => invoke<LandingState>(orgId, 'load'),
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  if (query.isPending) return <p role="status">Carregando a landing page…</p>;
  if (query.isError) return (
    <div className="space-y-3">
      <p role="alert">{query.error.message}</p>
      <Button variant="outline" onClick={() => void query.refetch()}>Tentar novamente</Button>
    </div>
  );
  return <Editor orgId={orgId} initial={query.data} />;
}

function AssetField({ label, image, onFile, onRemove }: {
  label: string;
  image?: string;
  onFile: (file: File) => void;
  onRemove?: () => void;
}) {
  return (
    <div className="space-y-2">
      <Label className="block space-y-2">
        <span>{label}</span>
        <Input type="file" accept={Object.keys(extensions).join(',')} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) onFile(file);
        }} />
      </Label>
      {image && <img className="h-16 max-w-full rounded object-contain" src={image} alt={label} />}
      {onRemove && <Button type="button" size="sm" variant="ghost" onClick={onRemove}>Remover imagem</Button>}
    </div>
  );
}

function Editor({ orgId, initial }: { orgId: string; initial: LandingState }) {
  const [draft, setDraft] = useState(initial.draft);
  const [savedDraft, setSavedDraft] = useState(initial.draft);
  const [pendingFiles, setPendingFiles] = useState<Record<string, File>>({});
  const uploadedPaths = useRef(new Set<string>());
  const [images, setImages] = useState(initial.images);
  const [url, setUrl] = useState(initial.url);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [preview, setPreview] = useState('');
  const [confirmUnpublish, setConfirmUnpublish] = useState(false);
  const [mobile, setMobile] = useState(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(savedDraft);
  const usedPaths = new Set([...Object.values(draft.photos), ...draft.banks.map(item => item.logo)]);
  const assetsToUpload = Object.entries(pendingFiles).filter(([path]) => usedPaths.has(path));

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft(previous => ({ ...previous, [key]: value }));
  const photo = (key: Photo, path: string, image: string) => {
    setDraft(previous => ({ ...previous, photos: { ...previous.photos, [key]: path } }));
    setImages(previous => ({ ...previous, photos: { ...previous.photos, [key]: image } }));
  };
  const bank = (index: number, patch: Partial<Draft['banks'][number]>) =>
    setDraft(previous => ({ ...previous, banks: previous.banks.map((row, i) => i === index ? { ...row, ...patch } : row) }));
  const bankImage = (index: number, path: string, image: string) => {
    bank(index, { logo: path });
    setImages(previous => ({ ...previous, banks: previous.banks.map((row, i) => i === index ? { ...row, logo: image } : row) }));
  };

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    setStatus('');
    try { await work(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Não foi possível concluir a solicitação.'); }
    finally { setBusy(false); }
  }

  async function upload(file: File, apply: (path: string, image: string) => void) {
    await run(async () => {
      const ext = extensions[file.type];
      if (!ext || file.size > 5 * 1024 * 1024) throw new Error('Escolha uma imagem JPG, PNG, WebP ou GIF de até 5 MB.');
      const path = `${orgId}/${crypto.randomUUID()}.${ext}`;
      setPendingFiles(previous => ({ ...previous, [path]: file }));
      const reader = new FileReader();
      reader.onload = () => apply(path, String(reader.result));
      reader.onerror = () => apply(path, '');
      reader.readAsDataURL(file);
      await new Promise<void>(resolve => { reader.onloadend = () => resolve(); });
    });
  }

  async function act(action: 'save' | 'preview' | 'publish' | 'unpublish') {
    await run(async () => {
      if (action === 'save') {
        for (const [path, file] of assetsToUpload) {
          if (uploadedPaths.current.has(path)) continue;
          const { error } = await supabase.storage.from('landing-assets').upload(path, file);
          if (error) throw new Error('Não foi possível enviar a imagem.');
          uploadedPaths.current.add(path);
        }
      }
      const result = await invoke<{ url?: string | null; html?: string }>(orgId, action, draft);
      if (action === 'save') {
        setSavedDraft(draft);
        setPendingFiles({});
      }
      if (action === 'preview') setPreview(result.html || '');
      if (action === 'publish' || action === 'unpublish') setUrl(result.url || null);
      if (action === 'unpublish') setConfirmUnpublish(false);
      setStatus({
        save: 'Rascunho salvo.',
        preview: '',
        publish: 'Landing page publicada.',
        unpublish: 'Landing page despublicada.',
      }[action]);
    });
  }

  return (
    <div className="space-y-4">
      <fieldset disabled={busy} className="space-y-4">
        <Card>
          <CardHeader><CardTitle className="text-base">Landing Page · {initial.name}</CardTitle></CardHeader>
          <CardContent className="space-y-4">
            <Label className="block space-y-2">
              <span>Subdomínio</span>
              <span className="flex flex-wrap items-center gap-2">
                <Input className="w-full max-w-64" value={draft.slug} maxLength={63} autoComplete="off"
                  onChange={event => update('slug', event.target.value.toLowerCase())} />
                <span className="text-muted-foreground">.solarzap.com.br</span>
              </span>
            </Label>
            {url && <a className="block break-all text-sm text-primary underline" href={url} target="_blank" rel="noreferrer">{url}</a>}
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {metrics.map(([key, label, max, step]) => (
                <Label key={key} className="block space-y-2">
                  <span>{label}</span>
                  <Input type="number" min={0} max={max} step={step} value={draft[key]}
                    onChange={event => update(key, event.target.value)} />
                </Label>
              ))}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              {draft.testimonials.map((id, index) => (
                <Label key={index} className="block space-y-2">
                  <span>Depoimento {index + 1}</span>
                  <select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={id}
                    onChange={event => update('testimonials', draft.testimonials.map((value, i) => i === index ? event.target.value : value))}>
                    <option value="">Nenhum</option>
                    {initial.testimonials.map(row => (
                      <option key={row.id} value={row.id} disabled={draft.testimonials[1 - index] === row.id}>
                        {row.name} · {row.text.slice(0, 80)}
                      </option>
                    ))}
                  </select>
                </Label>
              ))}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Fotografias</CardTitle></CardHeader>
          <CardContent className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {(Object.keys(photos) as Photo[]).map(key => (
              <AssetField key={key} label={photos[key]} image={images.photos[key]}
                onFile={file => void upload(file, (path, image) => photo(key, path, image))}
                onRemove={draft.photos[key] ? () => photo(key, '', '') : undefined} />
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="text-base">Bancos parceiros</CardTitle></CardHeader>
          <CardContent className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {draft.banks.map((row, index) => (
              <div className="space-y-3 rounded-md border p-3" key={index}>
                <Label className="block space-y-2">
                  <span>Instituição {index + 1}</span>
                  <Input value={row.name} maxLength={100} onChange={event => bank(index, { name: event.target.value })} />
                </Label>
                <AssetField label={`Logo da instituição ${index + 1}`} image={images.banks[index].logo}
                  onFile={file => void upload(file, (path, image) => bankImage(index, path, image))}
                  onRemove={row.logo ? () => bankImage(index, '', '') : undefined} />
              </div>
            ))}
          </CardContent>
        </Card>
        <div className="flex flex-wrap gap-2">
          <FloatingSave dirty={dirty} saving={busy} onSave={() => act('save')} />
          <Button variant="outline" disabled={assetsToUpload.length > 0} onClick={() => void act('preview')}>Visualizar</Button>
          <Button disabled={dirty} onClick={() => void act('publish')}>{url ? 'Publicar alterações' : 'Publicar'}</Button>
          {url && <Button variant="outline" onClick={() => setConfirmUnpublish(true)}>Despublicar</Button>}
        </div>
      </fieldset>
      {busy && <p role="status" className="text-sm text-muted-foreground">Processando…</p>}
      {status && <p role="status" className="text-sm">{status}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Dialog open={Boolean(preview)} onOpenChange={open => { if (!open) setPreview(''); }}>
        <DialogContent className="flex h-[90dvh] w-[96vw] max-w-6xl flex-col">
          <DialogHeader><DialogTitle>Prévia da landing page</DialogTitle></DialogHeader>
          <div className="flex gap-2">
            <Button variant={mobile ? 'outline' : 'secondary'} size="sm" onClick={() => setMobile(false)}>Desktop</Button>
            <Button variant={mobile ? 'secondary' : 'outline'} size="sm" onClick={() => setMobile(true)}>Celular</Button>
          </div>
          <iframe title="Prévia da landing page" className={`mx-auto min-h-0 flex-1 rounded border bg-white ${mobile ? 'w-full max-w-[390px]' : 'w-full'}`}
            srcDoc={preview} sandbox="allow-scripts allow-forms" />
        </DialogContent>
      </Dialog>
      <Dialog open={confirmUnpublish} onOpenChange={setConfirmUnpublish}>
        <DialogContent>
          <DialogHeader><DialogTitle>Despublicar a landing page?</DialogTitle></DialogHeader>
          <p>O endereço deixará de receber visitantes. Você poderá publicar o rascunho novamente.</p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setConfirmUnpublish(false)}>Cancelar</Button>
            <Button variant="destructive" disabled={busy} onClick={() => void act('unpublish')}>Despublicar</Button>
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </DialogContent>
      </Dialog>
    </div>
  );
}
