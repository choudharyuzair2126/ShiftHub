// Real Pakistani cities for the city-field suggestions. The backend
// validates the final value against its full list.
export const CITY_SUGGESTIONS = [
  "Sahiwal", "Arifwala", "Pakpattan", "Okara", "Chichawatni", "Lahore",
  "Karachi", "Islamabad", "Rawalpindi", "Faisalabad", "Multan", "Peshawar",
  "Quetta", "Gujranwala", "Sialkot", "Hyderabad", "Bahawalpur", "Sargodha",
  "Kasur", "Sheikhupura", "Jhang", "Rahim Yar Khan", "Dera Ghazi Khan",
  "Gujrat", "Jhelum", "Chakwal", "Attock", "Vehari", "Khanewal", "Burewala",
  "Mianwali", "Bhakkar", "Layyah", "Muzaffargarh", "Lodhran", "Narowal",
  "Hafizabad", "Mandi Bahauddin", "Toba Tek Singh", "Bahawalnagar",
  "Abbottabad", "Mansehra", "Mardan", "Swabi", "Kohat", "Bannu", "Sukkur",
  "Larkana", "Nawabshah", "Mirpur Khas", "Gilgit", "Skardu",
  "Muzaffarabad", "Mirpur", "Gwadar",
];

export function cityDatalist(id = "city-suggestions") {
  return `<datalist id="${id}">${CITY_SUGGESTIONS.map(c => `<option value="${c}">`).join("")}</datalist>`;
}
