import { Button as BaseButton } from '@base-ui/react/button';
import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentPropsWithoutRef } from 'react';
import { cn } from '@/core/utils/cn';

/**
 * 基于 `@base-ui/react/button` 无头原语与 Cobalt 令牌封装的基础按钮组件。
 *
 * @author Ateng
 * @since 2026-12-30
 */

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 rounded-[var(--solid-desktop-radius-md)] border font-medium transition-colors select-none cursor-pointer disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        primary:
          'border-transparent bg-brand text-brand-ink hover:bg-brand-hover',
        secondary:
          'border-border bg-surface text-ink hover:bg-subtle',
        ghost:
          'border-transparent bg-transparent text-ink-secondary hover:bg-subtle hover:text-ink',
        danger:
          'border-transparent bg-danger-soft text-danger hover:bg-danger hover:text-white',
      },
      size: {
        sm: 'h-7 px-2.5 text-xs',
        md: 'h-8 px-3 text-[13px]',
        icon: 'h-7 w-7 p-0',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      size: 'md',
    },
  },
);

export type ButtonProps = ComponentPropsWithoutRef<typeof BaseButton> &
  VariantProps<typeof buttonVariants>;

export function Button({ className, variant, size, ...props }: ButtonProps) {
  return <BaseButton className={cn(buttonVariants({ variant, size }), className)} {...props} />;
}
