/**
 * Cinemas Bailey can book as a guest.
 *
 * Filmhouse branches are the ones named on filmhouseng.com. Genesis and Viva
 * branches are the ones their own pages and listings name. A city that is not
 * here is asked, not assumed to be Lagos.
 */

export type CinemaChain = 'filmhouse' | 'genesis' | 'viva';

export interface CinemaBranch {
  readonly id: string;
  readonly chain: CinemaChain;
  readonly name: string;
  readonly city: string;
  /** The area a person is likely to name, such as Lekki or Surulere. */
  readonly area: string;
  readonly url: string;
}

const FILMHOUSE = 'https://www.filmhouseng.com/';
const GENESIS = 'https://genesiscinemas.com/';
const VIVA = 'https://web.vivacinemas.com/';

export const CINEMA_BRANCHES: readonly CinemaBranch[] = [
  { id: 'cinema:filmhouse:akure', chain: 'filmhouse', name: 'Filmhouse Akure', city: 'Akure', area: 'Akure', url: FILMHOUSE },
  { id: 'cinema:filmhouse:benin', chain: 'filmhouse', name: 'Filmhouse Benin', city: 'Benin', area: 'Benin', url: FILMHOUSE },
  { id: 'cinema:filmhouse:dugbe', chain: 'filmhouse', name: 'Filmhouse Dugbe', city: 'Ibadan', area: 'Dugbe', url: FILMHOUSE },
  { id: 'cinema:filmhouse:jericho', chain: 'filmhouse', name: 'Filmhouse Jericho Mall', city: 'Ibadan', area: 'Jericho', url: FILMHOUSE },
  { id: 'cinema:filmhouse:samonda', chain: 'filmhouse', name: 'Filmhouse Samonda', city: 'Ibadan', area: 'Samonda', url: FILMHOUSE },
  { id: 'cinema:filmhouse:ilorin', chain: 'filmhouse', name: 'Filmhouse Ilorin', city: 'Ilorin', area: 'Ilorin', url: FILMHOUSE },
  { id: 'cinema:filmhouse:landmark', chain: 'filmhouse', name: 'Filmhouse Landmark', city: 'Lagos', area: 'Victoria Island', url: FILMHOUSE },
  { id: 'cinema:filmhouse:lekki-imax', chain: 'filmhouse', name: 'Filmhouse Lekki IMAX', city: 'Lagos', area: 'Lekki', url: FILMHOUSE },
  { id: 'cinema:filmhouse:circle-mall', chain: 'filmhouse', name: 'Filmhouse Circle Mall', city: 'Lagos', area: 'Lekki', url: FILMHOUSE },
  { id: 'cinema:filmhouse:oniru', chain: 'filmhouse', name: 'Filmhouse Oniru', city: 'Lagos', area: 'Oniru', url: FILMHOUSE },
  { id: 'cinema:filmhouse:ikota', chain: 'filmhouse', name: 'Filmhouse Ikota', city: 'Lagos', area: 'Ikota', url: FILMHOUSE },
  { id: 'cinema:filmhouse:palms-lekki', chain: 'filmhouse', name: 'Filmhouse Palms Lekki', city: 'Lagos', area: 'Lekki', url: FILMHOUSE },
  { id: 'cinema:filmhouse:surulere', chain: 'filmhouse', name: 'Filmhouse Surulere', city: 'Lagos', area: 'Surulere', url: FILMHOUSE },
  { id: 'cinema:genesis:gateway-abuja', chain: 'genesis', name: 'Genesis Gateway Mall', city: 'Abuja', area: 'Lugbe', url: GENESIS },
  { id: 'cinema:genesis:ceddi', chain: 'genesis', name: 'Genesis Ceddi Plaza', city: 'Abuja', area: 'Central', url: GENESIS },
  { id: 'cinema:genesis:asaba', chain: 'genesis', name: 'Genesis Asaba Mall', city: 'Asaba', area: 'Asaba', url: GENESIS },
  { id: 'cinema:genesis:owerri', chain: 'genesis', name: 'Genesis Owerri Mall', city: 'Owerri', area: 'Owerri', url: GENESIS },
  { id: 'cinema:genesis:warri', chain: 'genesis', name: 'Genesis Delta Mall', city: 'Warri', area: 'Effurun', url: GENESIS },
  { id: 'cinema:genesis:port-harcourt', chain: 'genesis', name: 'Genesis Port Harcourt', city: 'Port Harcourt', area: 'GRA', url: GENESIS },
  { id: 'cinema:genesis:benin', chain: 'genesis', name: 'Genesis Benin', city: 'Benin', area: 'Benin', url: GENESIS },
  { id: 'cinema:genesis:festac', chain: 'genesis', name: 'Genesis Festival Mall', city: 'Lagos', area: 'Festac', url: GENESIS },
  { id: 'cinema:genesis:maryland', chain: 'genesis', name: 'Genesis Maryland Mall', city: 'Lagos', area: 'Maryland', url: GENESIS },
  { id: 'cinema:genesis:lekki-purple', chain: 'genesis', name: 'Genesis Lekki Purple', city: 'Lagos', area: 'Lekki', url: GENESIS },
  { id: 'cinema:genesis:awka', chain: 'genesis', name: 'Genesis Awka', city: 'Awka', area: 'Awka', url: GENESIS },
  { id: 'cinema:genesis:uyo', chain: 'genesis', name: 'Genesis Ibom Tropicana', city: 'Uyo', area: 'Uyo', url: GENESIS },
  { id: 'cinema:genesis:ajah', chain: 'genesis', name: 'Genesis Novare Mall', city: 'Lagos', area: 'Ajah', url: GENESIS },
  { id: 'cinema:genesis:palms-lekki', chain: 'genesis', name: 'Genesis Palms Lekki', city: 'Lagos', area: 'Lekki', url: GENESIS },
  { id: 'cinema:genesis:enugu', chain: 'genesis', name: 'Genesis Polo Park', city: 'Enugu', area: 'Polo Park', url: GENESIS },
  { id: 'cinema:viva:enugu', chain: 'viva', name: 'Viva Enugu', city: 'Enugu', area: 'Polo Park', url: VIVA },
  { id: 'cinema:viva:ibadan', chain: 'viva', name: 'Viva Ibadan', city: 'Ibadan', area: 'Ring Road', url: VIVA },
  { id: 'cinema:viva:ilorin', chain: 'viva', name: 'Viva Ilorin', city: 'Ilorin', area: 'Fate Road', url: VIVA },
  { id: 'cinema:viva:ota', chain: 'viva', name: 'Viva Ota', city: 'Ota', area: 'Ota', url: VIVA },
  { id: 'cinema:viva:ikeja', chain: 'viva', name: 'Viva Ikeja', city: 'Lagos', area: 'Ikeja', url: VIVA },
  { id: 'cinema:viva:lekki', chain: 'viva', name: 'Viva Lekki', city: 'Lagos', area: 'Lekki', url: VIVA },
];

function fold(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Filmhouse is switched off until its bot wall is solved. Its branches stay
 * here so the page reader and its tests are ready when it comes back.
 */
const FILMHOUSE_ENABLED = false;

function listed(): readonly CinemaBranch[] {
  return FILMHOUSE_ENABLED ? CINEMA_BRANCHES : CINEMA_BRANCHES.filter((branch) => branch.chain !== 'filmhouse');
}

/**
 * Branches a person can reach from the place they named.
 *
 * An area beats a whole city: "Lekki" is the Lekki screens, not every Lagos
 * cinema. A city with no branch is an empty list, so the caller asks rather
 * than assuming Lagos.
 */
export function branchesNear(place: string): CinemaBranch[] {
  const asked = fold(place);
  if (asked === '') return [];
  const available = listed();
  const area = available.filter((branch) => fold(branch.area) === asked);
  if (area.length > 0) return area;
  return available.filter((branch) => fold(branch.city) === asked);
}

export function branchById(id: string): CinemaBranch | null {
  return CINEMA_BRANCHES.find((branch) => branch.id === id) ?? null;
}
