/** A member's name as the others see it: the chosen name, else the part of the email before "@". */
export const displayName = (u: { email: string; name: string | null }): string => u.name?.trim() || u.email.split("@")[0]!;
