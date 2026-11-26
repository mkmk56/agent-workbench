import { useEffect, useRef, useState } from 'react';

/**
 * Loading mode C — blur-to-sharp image reveal (2026-11-26).
 *
 * Images start at 14px blur + transparency and settle to sharp in 300ms
 * (`cubic-bezier(0.16, 1, 0.3, 1)`). `filter` is the one documented exception
 * to the transform/opacity rule, and it only ever runs on image appearance.
 *
 * A cached image can finish before React attaches `onLoad`, so the effect
 * also checks `img.complete`. Under `prefers-reduced-motion` the CSS drops the
 * blur and keeps a short opacity fade.
 */
export function BlurUpImage({
  src,
  alt = '',
  className,
  loading,
  draggable,
  title,
}: {
  src: string;
  alt?: string;
  className?: string;
  loading?: 'lazy' | 'eager';
  draggable?: boolean;
  title?: string;
}) {
  const ref = useRef<HTMLImageElement | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setLoaded(false);
    if (ref.current?.complete === true && ref.current.naturalWidth > 0) {
      setLoaded(true);
    }
  }, [src]);

  return (
    <img
      ref={ref}
      className={['blur-up', loaded ? 'is-loaded' : '', className].filter(Boolean).join(' ')}
      src={src}
      alt={alt}
      title={title}
      loading={loading}
      draggable={draggable}
      onLoad={() => setLoaded(true)}
    />
  );
}