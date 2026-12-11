/** The TryMyDev mark: four quarter discs, two filled and two outlined, in the text colour it is given. */
export function Mark({ size }: { size: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="7 7 86 86" aria-hidden="true" className="mark">
      <path
        d="M46.5 43.5L46.5 10.53A3 3 0 0 0 43.01 7.57A43 43 0 0 0 7.57 43.01A3 3 0 0 0 10.53 46.5L43.5 46.5A3 3 0 0 0 46.5 43.5ZM53.5 56.5L53.5 89.47A3 3 0 0 0 56.99 92.43A43 43 0 0 0 92.43 56.99A3 3 0 0 0 89.47 53.5L56.5 53.5A3 3 0 0 0 53.5 56.5Z"
        fill="currentColor"
      />
      <path
        d="M54.75 43.5L54.75 10.53A1.75 1.75 0 0 1 56.78 8.8A41.75 41.75 0 0 1 91.2 43.22A1.75 1.75 0 0 1 89.47 45.25L56.5 45.25A1.75 1.75 0 0 1 54.75 43.5ZM45.25 56.5L45.25 89.47A1.75 1.75 0 0 1 43.22 91.2A41.75 41.75 0 0 1 8.8 56.78A1.75 1.75 0 0 1 10.53 54.75L43.5 54.75A1.75 1.75 0 0 1 45.25 56.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
    </svg>
  )
}
