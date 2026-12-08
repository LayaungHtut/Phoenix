import { type ComponentProps } from "solid-js"

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      {/* Outer rising Phoenix wings */}
      <path
        data-slot="logo-logo-mark-shadow"
        d="M12 21L8.5 16.5L3 14L6.5 11.2L2 6.5L9.2 9.5L12 3L14.8 9.5L22 6.5L17.5 11.2L21 14L15.5 16.5L12 21Z"
        fill="var(--v2-red-400, #f87171)"
        fill-opacity="0.32"
      />
      {/* Inner Phoenix crest & core flame */}
      <path
        data-slot="logo-logo-mark-o"
        d="M12 3.2L14.2 9.2L20.5 6.8L16.2 11.6L19.2 14.1L14.5 15.8L12 20.5L9.5 15.8L4.8 14.1L7.8 11.6L3.5 6.8L9.8 9.2L12 3.2ZM12 8.2L10.6 12.2L12 15.8L13.4 12.2L12 8.2Z"
        fill="var(--v2-icon-icon-accent, #e85d5d)"
      />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 96 96"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      {/* Soft rose glow halo */}
      <path
        d="M48 86L33 66L10 56L26 44L8 24L37 36L48 10L59 36L88 24L70 44L86 56L63 66L48 86Z"
        fill="var(--v2-red-300, #fca5a5)"
        fill-opacity="0.28"
      />
      {/* Primary sweeping Phoenix wings */}
      <path
        d="M48 12L57.5 36.5L83 26.5L65.5 46L78 56.5L58.5 63.5L48 83L37.5 63.5L18 56.5L30.5 46L13 26.5L38.5 36.5L48 12Z"
        fill="var(--v2-icon-icon-accent, #e85d5d)"
      />
      {/* Inner ember core */}
      <path
        d="M48 28L54 46L48 64L42 46L48 28Z"
        fill="var(--v2-red-200, #fde0e0)"
      />
    </svg>
  )
}

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 220 40"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      {/* Phoenix wing emblem */}
      <g>
        <path
          d="M20 36L13.5 27.5L4 23.2L10.8 18L3 9.5L15.2 14.5L20 3.5L24.8 14.5L37 9.5L29.2 18L36 23.2L26.5 27.5L20 36Z"
          fill="var(--v2-red-400, #f87171)"
          fill-opacity="0.28"
        />
        <path
          d="M20 5L24 15.2L34.5 11L27.2 19.2L32.5 23.5L24.4 26.4L20 34.5L15.6 26.4L7.5 23.5L12.8 19.2L5.5 11L16 15.2L20 5Z"
          fill="var(--v2-icon-icon-accent, #e85d5d)"
        />
        <path d="M20 12.2L22.6 19.5L20 26.8L17.4 19.5L20 12.2Z" fill="var(--v2-red-100, #fff1f1)" />
      </g>
      {/* PHOENIX geometric wordmark */}
      <g fill="var(--icon-strong-base, currentColor)">
        {/* P */}
        <path
          d="M50 9H62C66.4 9 69.5 11.9 69.5 16C69.5 20.1 66.4 23 62 23H54.5V31H50V9ZM54.5 19H61.5C63.6 19 65 17.8 65 16C65 14.2 63.6 13 61.5 13H54.5V19Z"
          fill="var(--v2-icon-icon-accent, #e85d5d)"
        />
        {/* H */}
        <path d="M74 9H78.5V18H88.5V9H93V31H88.5V22H78.5V31H74V9Z" fill="var(--v2-icon-icon-accent, #e85d5d)" />
        {/* O */}
        <path
          d="M108.5 8.5C115.1 8.5 120 13.3 120 20C120 26.7 115.1 31.5 108.5 31.5C101.9 31.5 97 26.7 97 20C97 13.3 101.9 8.5 108.5 8.5ZM108.5 27.3C112.6 27.3 115.4 24.3 115.4 20C115.4 15.7 112.6 12.7 108.5 12.7C104.4 12.7 101.6 15.7 101.6 20C101.6 24.3 104.4 27.3 108.5 27.3Z"
          fill="var(--v2-icon-icon-accent, #e85d5d)"
        />
        {/* E */}
        <path d="M124.5 9H141.5V13H129V18H139.5V22H129V27H141.5V31H124.5V9Z" />
        {/* N */}
        <path d="M146.5 9H151L162 23.4V9H166.5V31H162.3L151 16.3V31H146.5V9Z" />
        {/* I */}
        <path d="M172.5 9H177V31H172.5V9Z" />
        {/* X */}
        <path d="M182 9H187.2L193.5 17.5L199.8 9H205L196.2 20L205.5 31H200.2L193.5 22.4L186.8 31H181.5L190.8 20L182 9Z" />
      </g>
    </svg>
  )
}
