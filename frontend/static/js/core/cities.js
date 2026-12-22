// Real Pakistani cities for the city-field suggestions. The backend
// validates the final value against its full list, so a valid city that
// is not suggested here can still be typed manually.
export const CITY_SUGGESTIONS = [
  "Sahiwal", "Arifwala", "Pakpattan", "Okara", "Chichawatni", "Renala Khurd",
  "Depalpur", "Haveli Lakha", "Basirpur", "Lahore", "Karachi", "Islamabad",
  "Rawalpindi", "Faisalabad", "Multan", "Peshawar", "Quetta", "Gujranwala",
  "Sialkot", "Hyderabad", "Bahawalpur", "Sargodha", "Kasur", "Sheikhupura",
  "Jhang", "Rahim Yar Khan", "Dera Ghazi Khan", "Gujrat", "Jhelum", "Chakwal",
  "Attock", "Vehari", "Khanewal", "Burewala", "Mianwali", "Bhakkar", "Layyah",
  "Muzaffargarh", "Lodhran", "Narowal", "Hafizabad", "Mandi Bahauddin",
  "Toba Tek Singh", "Bahawalnagar", "Abbottabad", "Mansehra", "Mardan",
  "Swabi", "Kohat", "Bannu", "Sukkur", "Larkana", "Nawabshah", "Mirpur Khas",
  "Gilgit", "Skardu", "Muzaffarabad", "Mirpur", "Gwadar", "Wah Cantonment",
  "Taxila", "Murree", "Gujar Khan", "Daska", "Pasrur", "Sambrial", "Wazirabad",
  "Kharian", "Lala Musa", "Sarai Alamgir", "Dina", "Kamoke", "Muridke",
  "Ferozewala", "Shahdara", "Raiwind", "Pattoki", "Chunian", "Phool Nagar",
  "Nankana Sahib", "Sangla Hill", "Shahkot", "Jaranwala", "Samundri", "Gojra",
  "Kamalia", "Pir Mahal", "Tandlianwala", "Chak Jhumra", "Chiniot", "Bhalwal",
  "Sillanwali", "Shahpur", "Bhera", "Kot Momin", "Malakwal", "Phalia",
  "Khushab", "Joharabad", "Quaidabad", "Noorpur Thal", "Kundian", "Piplan",
  "Isa Khel", "Talagang", "Lawa", "Kallar Kahar", "Jand", "Pindi Gheb",
  "Hasan Abdal", "Fateh Jang", "Haripur", "Havelian", "Battagram", "Besham",
  "Mingora", "Khwazakhela", "Matta", "Batkhela", "Timergara", "Chitral",
  "Charsadda", "Nowshera", "Risalpur", "Hangu", "Karak", "Tank",
  "Lakki Marwat", "Dera Ismail Khan", "Kulachi", "Paharpur", "Kot Addu",
  "Taunsa", "Rajanpur", "Jampur", "Fazilpur", "Ali Pur", "Jatoi",
  "Shujaabad", "Jalalpur Pirwala", "Kahror Pacca", "Dunyapur", "Mailsi",
  "Hasilpur", "Chishtian", "Haroonabad", "Fort Abbas", "Minchinabad",
  "Ahmedpur East", "Yazman", "Liaquatpur", "Khanpur", "Sadiqabad",
  "Mian Channu", "Kabirwala", "Jahanian", "Qaboola",
  "Shorkot", "Ahmedpur Sial", "Athara Hazari", "Farooqabad", "Kala Shah Kaku",
  "Shakargarh", "Zafarwal", "Dijkot", "Lalian", "Bhowana", "Jhang Sadar",
  "Khairpur", "Rohri", "Pano Aqil", "Ghotki", "Daharki", "Mirpur Mathelo",
  "Shikarpur", "Jacobabad", "Kandhkot", "Kashmore", "Dadu", "Mehar",
  "Khairpur Nathan Shah", "Sehwan", "Kotri", "Jamshoro", "Hala", "Matiari",
  "Tando Adam", "Sanghar", "Shahdadpur", "Badin", "Matli", "Tando Allahyar",
  "Tando Muhammad Khan", "Digri", "Kunri", "Umerkot", "Mithi", "Islamkot",
  "Nagarparkar", "Kamber", "Ratodero", "Moro", "Naushahro Feroze", "Kandiaro",
  "Turbat", "Panjgur", "Pasni", "Ormara", "Khuzdar", "Hub", "Uthal", "Bela",
  "Mastung", "Kalat", "Kharan", "Nushki", "Chaman", "Zhob", "Loralai", "Sibi",
  "Dera Allah Yar", "Usta Muhammad", "Jaffarabad", "Naseerabad", "Kotli",
  "Bhimber", "Rawalakot", "Bagh", "Pallandri", "Haveli", "Hunza", "Chilas",
  "Astore", "Khaplu", "Shigar",
];

export function cityDatalist(id = "city-suggestions") {
  return `<datalist id="${id}">${CITY_SUGGESTIONS.map(c => `<option value="${c}">`).join("")}</datalist>`;
}
