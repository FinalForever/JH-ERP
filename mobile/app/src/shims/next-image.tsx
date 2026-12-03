/**
 * App 内置界面不运行 Next.js：打印模板渲染器（src/components/print/PrintRenderer.tsx）里的 next/image
 * 在 Vite 构建中映射到这个普通 <img> 实现（打印模板本来就使用 unoptimized 原图）。
 */
import { forwardRef, type ImgHTMLAttributes } from 'react';

type NextImageProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  src: string | { src: string };
  unoptimized?: boolean;
  priority?: boolean;
  fill?: boolean;
  quality?: number;
  placeholder?: string;
};

const Image = forwardRef<HTMLImageElement, NextImageProps>(function Image(props, ref) {
  const { src, unoptimized: _unoptimized, priority: _priority, fill: _fill, quality: _quality, placeholder: _placeholder, ...rest } = props;
  void _unoptimized; void _priority; void _fill; void _quality; void _placeholder;
  return <img ref={ref} src={typeof src === 'string' ? src : src.src} {...rest} />;
});

export default Image;
