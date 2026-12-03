/**
 * The membership rules and policies, from
 * docs/MembershipFormFinal-Ver-1.docx (spelling slips fixed). The standalone copy of the form in
 * public-site/membership-form.html carries the same text; change both together.
 */
export const CLUB_NAME = 'Manchester Titans Sporting Club';
export const CLUB_EMAIL = 'titansmanchester@gmail.com';

export const RULES = [
  'Membership is available to anyone 18 years of age or older. You promise NOT to use to conduct any fraudulent activity or have more than one Membership at any time.',
  'As a member of Manchester Titans Sports club, I understand the rules and responsibilities set by the club for its members and confirm that I will adhere to these whilst undertaking activities or representing the club. I understand that the club has the rights to initiate disciplinary procedure if found to be in violation.',
  'I understand that Manchester Titans Sports club will ensure the welfare and safety of all its members and attempt to deliver all its activities in a safe and conducive environment. However, I understand it is my responsibility to maintain my own and other members safety whilst undertaking these activities or representing the club. I understand that the Club cannot be held accountable to any personal injury or accident caused during the activity.',
  'I understand the membership fees of £25.00 and the yearly renewal fees of £10 are non-refundable.',
  'I give consent to Manchester Titans Sports club taking of photographs, whilst undertaking activities and understand the club will take all possible steps to ensure these images are used solely for the purposes they are intended. If I ever become aware that these images are being used inappropriately, I should inform the Club Executive or Welfare Officer immediately.',
  'I consent to my special category personal data provided to be shared with executive committee / coaches / coordinators for the purposes of the delivery of my safe participation in club activities. This data will not be shared or processed for any other purpose.',
  'I give my consent that if an emergency medical situation arises, the organization / club may act for the administration of first aid and/or other medical treatment that in the opinion of a qualified medical practitioner may be necessary. I also understand that in such circumstances all reasonable steps will be taken.',
  ['Complying with Applicable Laws', 'As a Member I agree that I will not post or link to content or forward/copy any messages that contains illegal or indecent content, including defamatory, vilifying, or misleading and deceptive content on any of our Social Media Platform.'],
  ['Discrimination, Sexual Harassment, and Bullying', 'The public in general, and Manchester Titans Sporting Club members, reflect a diverse set of customs, values, and points of view. So, I agree that I will not post or share any material that is offensive, harassing, discriminatory, embarrassing, intimidating, sexually explicit, bullying, hateful, racist, sexist, or otherwise inappropriate which is covered under EQUALITY ACT 2010.'],
];

export const CANCELLATION_POLICY = `You can cancel your membership with the club anytime by contacting the club admin team by email ${CLUB_EMAIL}. However, any membership fee paid will be NON-REFUNDABLE.`;

/** The health questions, in the form's order: [answer key, details key, question]. */
export const HEALTH_QUESTIONS = [
  ['activityRestrictions', 'activityRestrictionsDetails', 'Are there any activities in which you cannot participate?'],
  ['medicalConditions', 'medicalConditionsDetails', 'Are there any disabilities or medical conditions to be aware of?'],
  ['allergies', 'allergiesDetails', 'Do you have any allergies?'],
];
