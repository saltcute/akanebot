// Everything shown here can come from strangers in a chat, so text only ever enters the page as text nodes.

import { useEffect, useRef, useState } from "preact/hooks";
import type { ImageEdit, ImagesPage, SavedImage } from "../api-types.ts";
import type { Tab } from "./app.tsx";
import { showPerson } from "./dialogs.tsx";
import {
    act,
    api,
    apiBlob,
    confirm,
    forgotten,
    formatTime,
    LoadMore,
    type Option,
    openModal,
    Pill,
    Search,
    Select,
    Tally,
    useDebounced,
    useInfiniteList,
    useRoster,
    useStore,
} from "./ui.tsx";

const IMAGES_PER_PAGE = 24;
/** Pictures this far outside the pane are let go, because a long scroll through GIFs would otherwise hold hundreds of megabytes. */
const KEEP_LOADED_MARGIN = "800px";

const keyOf = (image: SavedImage) => image.id;

/** Pictures need the auth header, so a plain src can't fetch them. Each is fetched as it nears the view and released as it leaves. */
function Preview({ image }: { image: SavedImage }) {
    const ref = useRef<HTMLDivElement>(null);
    const [url, setUrl] = useState<string | undefined>(undefined);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        const frame = ref.current;
        if (!frame) return;
        let current: string | undefined;
        let wanted = false;
        const release = () => {
            if (current) URL.revokeObjectURL(current);
            current = undefined;
            setUrl(undefined);
        };
        const observer = new IntersectionObserver(
            async ([entry]) => {
                wanted = entry?.isIntersecting ?? false;
                if (!wanted) return release();
                if (current) return;
                try {
                    const blob = await apiBlob(`/images/${image.id}/content`);
                    if (!wanted || current) return;
                    current = URL.createObjectURL(blob);
                    setUrl(current);
                } catch {
                    setFailed(true);
                }
            },
            { root: frame.closest(".scroll"), rootMargin: KEEP_LOADED_MARGIN },
        );
        observer.observe(frame);
        return () => {
            wanted = false;
            observer.disconnect();
            if (current) URL.revokeObjectURL(current);
        };
    }, [image.id]);
    let content = null;
    if (failed) content = <span class="meta">Couldn't load this picture</span>;
    else if (url) content = <img src={url} alt={image.description} />;
    return (
        <div class="image-frame" ref={ref}>
            {content}
        </div>
    );
}

function Picture({ image }: { image: SavedImage }) {
    if (image.link !== null) {
        // Only ever a link to a GIF site, and the page may not load anything from those, so it opens in its own tab.
        return (
            <div class="image-frame">
                <a href={image.link} target="_blank" rel="noreferrer noopener">
                    Open GIF link
                </a>
            </div>
        );
    }
    return <Preview image={image} />;
}

function EditForm({ image, close }: { image: SavedImage; close: (saved?: ImageEdit) => void }) {
    const [description, setDescription] = useState(image.description);
    const [useFor, setUseFor] = useState(image.useFor);
    const save = (event: Event) => {
        event.preventDefault();
        act(async () => {
            close(await api<ImageEdit>(`/images/${image.id}`, { method: "PATCH", body: { description, useFor } }));
        }, "Saved");
    };
    return (
        <>
            <h2>Edit picture</h2>
            <form onSubmit={save}>
                <label class="field">
                    What she sees it as
                    <textarea rows={3} required maxLength={200} value={description} onInput={(event) => setDescription(event.currentTarget.value)} />
                </label>
                <label class="field">
                    Good for
                    <input type="text" required maxLength={40} value={useFor} onInput={(event) => setUseFor(event.currentTarget.value)} />
                </label>
                <div class="actions">
                    <button type="button" class="push" onClick={() => close()}>
                        Cancel
                    </button>
                    <button class="primary" type="submit">
                        Save
                    </button>
                </div>
            </form>
        </>
    );
}

function Card({ image, onEdit, onDelete }: { image: SavedImage; onEdit: (image: SavedImage) => void; onDelete: (image: SavedImage) => void }) {
    return (
        <article class="card image-card">
            <Picture image={image} />
            <p>{image.description}</p>
            <p class="meta">Good for: {image.useFor}</p>
            <p class="meta">
                From{" "}
                <button type="button" class="link" onClick={() => showPerson(image.userKey)}>
                    {image.posterName}
                </button>{" "}
                in {image.scopeName}, {formatTime(image.savedAt)}
            </p>
            <div class="actions">
                {image.link === null ? undefined : <Pill>Link</Pill>}
                {image.timesSent > 0 ? <Pill tone="ok">{`Sent ${image.timesSent}×`}</Pill> : <Pill>Never sent</Pill>}
                <span class="row-time">Liked {image.appeal.toFixed(2)}</span>
                <button type="button" class="push" onClick={() => onEdit(image)}>
                    Edit
                </button>
                <button type="button" onClick={() => onDelete(image)}>
                    Delete
                </button>
            </div>
        </article>
    );
}

function View() {
    const [search, setSearch] = useState("");
    const [scope, setScope] = useState("");
    const [user, setUser] = useState("");
    const people = useRoster();
    const q = useDebounced(search.trim());
    const filters = { q, scope, user };
    const list = useInfiniteList<SavedImage, Pick<ImagesPage, "scopes">>({
        keyOf,
        pageSize: IMAGES_PER_PAGE,
        query: JSON.stringify(filters),
        fetchPage: async ({ offset }) => {
            const query = new URLSearchParams({ limit: String(IMAGES_PER_PAGE), offset: String(offset) });
            for (const [name, value] of Object.entries(filters)) if (value) query.set(name, value);
            const { images, total, scopes } = await api<ImagesPage>(`/images?${query}`);
            return { items: images, total, extra: { scopes } };
        },
    });

    const timesForgotten = useStore(forgotten);
    // Someone being forgotten deletes every picture they posted.
    useEffect(() => {
        if (timesForgotten > 0) list.reload();
    }, [timesForgotten]);

    const edit = async (image: SavedImage) => {
        const saved = await openModal<ImageEdit>((close) => <EditForm image={image} close={close} />);
        if (saved) list.replace(image.id, { ...image, ...saved });
    };
    const remove = async (image: SavedImage) => {
        const agreed = await confirm({
            title: "Delete this picture?",
            message: "She can't send it again, but she can save it again if someone posts it.",
            action: "Delete",
        });
        if (!agreed) return;
        act(async () => {
            await api(`/images/${image.id}`, { method: "DELETE" });
            list.remove(image.id);
        }, "Deleted");
    };

    return (
        <main class="split one-pane">
            <section class="pane" aria-label="Saved pictures">
                <div class="toolbar">
                    <Search label="Search pictures" value={search} onInput={setSearch} />
                    <Select
                        label="Saved in"
                        value={scope}
                        onChange={setScope}
                        options={[["", "All conversations"], ...(list.extra.scopes ?? []).map((option): Option => [option.key, option.name])]}
                    />
                    <Select
                        label="Posted by"
                        value={user}
                        onChange={setUser}
                        options={[["", "Everyone"], ...people.map((person): Option => [person.key, person.name])]}
                    />
                    <Tally list={list} noun={["picture", "pictures"]} />
                </div>
                <div class="scroll" key={list.generation}>
                    {list.items.length > 0 ? (
                        <div class="cards image-cards">
                            {list.items.map((image) => (
                                <Card key={image.id} image={image} onEdit={edit} onDelete={remove} />
                            ))}
                        </div>
                    ) : undefined}
                    <LoadMore list={list} empty="No saved pictures match." />
                </div>
            </section>
        </main>
    );
}

export const imagesTab: Tab = { label: "Images", view: View };
